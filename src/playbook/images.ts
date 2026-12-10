/**
 * Playbook screenshots, stored in the database. playbook_image_data holds each
 * distinct image once (by sha256: the same picture pasted twice is one blob)
 * and playbook_images places it in a section of an entry or a setup.
 *
 * Only PNG, JPEG and WebP are taken, and the bytes must say so: the declared
 * type is checked against the file's magic bytes, so an SVG or HTML page
 * labelled image/png never gets in. Images are served by numeric id only.
 *
 * A blob is deleted in the same transaction as the last row using it (image
 * delete here, entry delete in entries.ts). Any change to an entry's image
 * also bumps the entry's updated_at, so the hand-off comparison sees a
 * deleted screenshot as a newer entry rather than nothing at all.
 */
import crypto from 'crypto';
import type Database from 'better-sqlite3';
import { getDb } from '../db/schema';
import { cleanEnum, cleanId, cleanLine } from './fields';
import {
  ENTRY_SECTIONS, IMAGE_MIMES, imageUrl, nowIso, PlaybookError, sectionRankSql,
  type ImageMime, type PlaybookImage, type Section,
} from './types';

/** The upload route's express.raw limit ('8mb'), checked here as well. */
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_CAPTION = 500;
const MAX_DIM = 100_000;
const MAX_ORDER = 500;

export type Owner = { entry_uid: string } | { setup_id: number };

const COLS = 'id, uid, entry_uid, setup_id, section, caption, mime, width, height, bytes, sort_order, created_at, updated_at';
type ImageRow = Omit<PlaybookImage, 'url'>;
const toImage = (r: ImageRow): PlaybookImage => ({ ...r, url: imageUrl(r.id) });

/** The image type the bytes themselves declare, or null. */
export function sniffImage(buf: Buffer): ImageMime | null {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

/** Pixel size from the file header (PNG IHDR, WebP VP8/VP8L/VP8X, JPEG SOFn), or null. */
export function imageSize(buf: Buffer, mime: ImageMime): { width: number; height: number } | null {
  try {
    if (mime === 'image/png') {
      if (buf.length < 24 || buf.toString('latin1', 12, 16) !== 'IHDR') return null;
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
    if (mime === 'image/webp') {
      const chunk = buf.toString('latin1', 12, 16);
      if (chunk === 'VP8 ' && buf.length >= 30) return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
      if (chunk === 'VP8L' && buf.length >= 25) {
        const bits = buf.readUInt32LE(21);
        return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
      }
      if (chunk === 'VP8X' && buf.length >= 30) return { width: buf.readUIntLE(24, 3) + 1, height: buf.readUIntLE(27, 3) + 1 };
      return null;
    }
    // JPEG: walk the marker segments to the first start-of-frame.
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) return null;
      const m = buf[i + 1];
      if (m === 0xff) { i += 1; continue; } // fill byte
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; } // no length
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
        return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
      }
      i += 2 + buf.readUInt16BE(i + 2);
    }
  } catch { /* a truncated header: no size */ }
  return null;
}

/** The media type of a Content-Type header, without parameters. */
function mediaType(contentType: string | undefined): string {
  return (contentType ?? '').split(';')[0].trim().toLowerCase();
}

function cleanDim(field: string, v: unknown): number | null {
  if (v === undefined || v === null || v === '') return null;
  const n = cleanId(field, v);
  if (n > MAX_DIM) throw new PlaybookError(400, `${field}: larger than ${MAX_DIM}`);
  return n;
}

/** The section an image may take under this owner: the nine entry sections, or 'setup' for a setup. */
function cleanSection(owner: Owner, v: unknown): Section {
  if ('setup_id' in owner) {
    if (v !== undefined && v !== null && v !== '' && v !== 'setup') throw new PlaybookError(400, "section: a setup's images use section 'setup'");
    return 'setup';
  }
  const s = cleanEnum('section', v, ENTRY_SECTIONS);
  if (!s) throw new PlaybookError(400, `section required (one of ${ENTRY_SECTIONS.join(', ')})`);
  return s;
}

const ownerOf = (r: { entry_uid: string | null; setup_id: number | null }): Owner =>
  r.entry_uid !== null ? { entry_uid: r.entry_uid } : { setup_id: r.setup_id as number };

function ownerWhere(owner: Owner): { sql: string; param: string | number } {
  return 'entry_uid' in owner ? { sql: 'entry_uid = ?', param: owner.entry_uid } : { sql: 'setup_id = ?', param: owner.setup_id };
}

/**
 * An image change is an edit of the entry it belongs to. A setup's row isn't
 * touched: setups.ts is rc_setups' one writer, and the hand-off compares a
 * setup's fields, not its timestamp.
 */
function touchOwner(db: Database.Database, owner: Owner, now: string): void {
  if ('entry_uid' in owner) db.prepare('UPDATE playbook_entries SET updated_at = ? WHERE uid = ?').run(now, owner.entry_uid);
}

function ownerExists(db: Database.Database, owner: Owner): boolean {
  return 'entry_uid' in owner
    ? db.prepare('SELECT 1 FROM playbook_entries WHERE uid = ?').get(owner.entry_uid) !== undefined
    : db.prepare('SELECT 1 FROM rc_setups WHERE id = ?').get(owner.setup_id) !== undefined;
}

const nextSortOrder = (db: Database.Database, owner: Owner, section: Section): number => {
  const w = ownerWhere(owner);
  return db.prepare(`SELECT COALESCE(MAX(sort_order), -1) + 1 FROM playbook_images WHERE ${w.sql} AND section = ?`).pluck().get(w.param, section) as number;
};

/** Delete the blobs no image row uses any more. Run inside the transaction that removed the rows. */
export function freeUnusedBlobs(db: Database.Database, shas: Iterable<string>): number {
  const del = db.prepare('DELETE FROM playbook_image_data WHERE sha256 = ? AND NOT EXISTS (SELECT 1 FROM playbook_images WHERE sha256 = ?)');
  let freed = 0;
  for (const sha of new Set(shas)) freed += del.run(sha, sha).changes;
  return freed;
}

export interface ImageUpload {
  owner: Owner;
  /** The request's Content-Type header. */
  contentType: string | undefined;
  /** The raw body (a Buffer when express.raw took it). */
  data: unknown;
  section?: unknown;
  caption?: unknown;
  /** The client's pixel size; the file header's wins when it can be read. */
  width?: unknown;
  height?: unknown;
}

/** Store an uploaded image under its owner, at the end of its section. */
export function addImage(up: ImageUpload): PlaybookImage {
  const declared = mediaType(up.contentType);
  if (!(IMAGE_MIMES as readonly string[]).includes(declared)) throw new PlaybookError(415, 'only PNG, JPEG or WebP images');
  const mime = declared as ImageMime;
  if (!Buffer.isBuffer(up.data) || up.data.length === 0) throw new PlaybookError(400, 'empty image');
  const data = up.data;
  if (data.length > MAX_IMAGE_BYTES) throw new PlaybookError(413, 'image is larger than 8 MB');
  if (sniffImage(data) !== mime) throw new PlaybookError(415, `the file is not a ${mime.slice(6).toUpperCase()} image`);
  const section = cleanSection(up.owner, up.section);
  const caption = cleanLine('caption', up.caption, MAX_CAPTION);
  const clientW = cleanDim('w', up.width);
  const clientH = cleanDim('h', up.height);
  const size = imageSize(data, mime);
  const width = size?.width || clientW;
  const height = size?.height || clientH;
  const sha256 = crypto.createHash('sha256').update(data).digest('hex');

  const db = getDb();
  const id = db.transaction(() => {
    if (!ownerExists(db, up.owner)) throw new PlaybookError(404, 'entry_uid' in up.owner ? 'entry not found' : 'setup not found');
    const now = nowIso();
    db.prepare('INSERT OR IGNORE INTO playbook_image_data (sha256, data, bytes, created_at) VALUES (?, ?, ?, ?)').run(sha256, data, data.length, now);
    const info = db.prepare(`
      INSERT INTO playbook_images (uid, sha256, entry_uid, setup_id, section, caption, mime, width, height, bytes, sort_order, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      crypto.randomUUID(), sha256,
      'entry_uid' in up.owner ? up.owner.entry_uid : null, 'setup_id' in up.owner ? up.owner.setup_id : null,
      section, caption, mime, width, height, data.length, nextSortOrder(db, up.owner, section), now, now,
    );
    touchOwner(db, up.owner, now);
    return Number(info.lastInsertRowid);
  })();
  return getImage(id)!;
}

export function getImage(id: number): PlaybookImage | null {
  const row = getDb().prepare(`SELECT ${COLS} FROM playbook_images WHERE id = ?`).get(id) as ImageRow | undefined;
  return row ? toImage(row) : null;
}

/** The row's type and content hash, for serving: the hash is the ETag, so a revalidation never reads the bytes. */
export function imageHead(id: number): { mime: string; sha256: string } | null {
  return (getDb().prepare('SELECT mime, sha256 FROM playbook_images WHERE id = ?').get(id) as
    { mime: string; sha256: string } | undefined) ?? null;
}

/** The stored bytes of one image, by content hash. */
export function blobData(sha256: string): Buffer | null {
  return (getDb().prepare('SELECT data FROM playbook_image_data WHERE sha256 = ?').pluck().get(sha256) as Buffer | undefined) ?? null;
}

/** An owner's images in display order (section, then sort order); one section with `section`. */
export function imagesOf(owner: Owner, section?: Section): PlaybookImage[] {
  const w = ownerWhere(owner);
  const rows = getDb().prepare(`
    SELECT ${COLS} FROM playbook_images WHERE ${w.sql} ${section ? 'AND section = ?' : ''}
    ORDER BY ${sectionRankSql('section')}, sort_order, id
  `).all(...(section ? [w.param, section] : [w.param])) as ImageRow[];
  return rows.map(toImage);
}

/**
 * Images of the entries linked to a setup with grade A: TA sections first,
 * then newest sessions. Setup and grade are the effective ones (a linked
 * entry's come from its trade's review).
 */
export function aGradeGallery(setupId: number): PlaybookImage[] {
  const rows = getDb().prepare(`
    SELECT ${COLS.split(', ').map((c) => `i.${c}`).join(', ')}
    FROM playbook_images i JOIN playbook_entries e ON e.uid = i.entry_uid
    LEFT JOIN playbook_reviews pr ON pr.trade_key = e.trade_key
    WHERE CASE WHEN e.trade_key IS NULL THEN e.setup_id ELSE pr.setup_id END = ?
      AND CASE WHEN e.trade_key IS NULL THEN e.grade ELSE pr.grade END = 'A'
    ORDER BY i.section IN ('ta_long', 'ta_short') DESC, e.session_date IS NULL, e.session_date DESC, e.updated_at DESC,
             ${sectionRankSql('i.section')}, i.sort_order, i.id
  `).all(setupId) as ImageRow[];
  return rows.map(toImage);
}

/** Change a caption, or move an image to another section of the same owner (it goes to the end). */
export function updateImage(id: number, body: Record<string, unknown>): PlaybookImage {
  const db = getDb();
  db.transaction(() => {
    const row = db.prepare('SELECT entry_uid, setup_id, section FROM playbook_images WHERE id = ?').get(id) as
      { entry_uid: string | null; setup_id: number | null; section: Section } | undefined;
    if (!row) throw new PlaybookError(404, 'image not found');
    const owner = ownerOf(row);
    const now = nowIso();
    const cols: string[] = [];
    const params: unknown[] = [];
    if ('caption' in body) { cols.push('caption'); params.push(cleanLine('caption', body.caption, MAX_CAPTION)); }
    if ('section' in body) {
      const section = cleanSection(owner, body.section);
      if (section !== row.section) {
        cols.push('section', 'sort_order');
        params.push(section, nextSortOrder(db, owner, section));
      }
    }
    db.prepare(`UPDATE playbook_images SET ${[...cols.map((c) => `${c} = ?`), 'updated_at = ?'].join(', ')} WHERE id = ?`).run(...params, now, id);
    touchOwner(db, owner, now);
  })();
  return getImage(id)!;
}

/** Delete one image, and its blob when nothing else uses it. False when there's no such image. */
export function deleteImage(id: number): boolean {
  const db = getDb();
  return db.transaction(() => {
    const row = db.prepare('SELECT sha256, entry_uid, setup_id FROM playbook_images WHERE id = ?').get(id) as
      { sha256: string; entry_uid: string | null; setup_id: number | null } | undefined;
    if (!row) return false;
    db.prepare('DELETE FROM playbook_images WHERE id = ?').run(id);
    freeUnusedBlobs(db, [row.sha256]);
    touchOwner(db, ownerOf(row), nowIso());
    return true;
  })();
}

/**
 * Set sort_order = position for each id. The ids must all be images of one
 * owner and one section (a 400 otherwise, with nothing changed). Returns that
 * section's images in their new order.
 */
export function reorderImages(raw: unknown): PlaybookImage[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new PlaybookError(400, 'ids: a list of image ids required');
  if (raw.length > MAX_ORDER) throw new PlaybookError(400, `ids: at most ${MAX_ORDER}`);
  const ids = raw.map((v) => cleanId('ids', v));
  if (new Set(ids).size !== ids.length) throw new PlaybookError(400, 'ids: each image once');
  const db = getDb();
  const target = db.transaction((): { owner: Owner; section: Section } => {
    const rows = db.prepare('SELECT id, entry_uid, setup_id, section FROM playbook_images WHERE id IN (SELECT value FROM json_each(?))')
      .all(JSON.stringify(ids)) as Array<{ id: number; entry_uid: string | null; setup_id: number | null; section: Section }>;
    if (rows.length !== ids.length) throw new PlaybookError(400, 'ids: unknown image');
    const key = (r: (typeof rows)[number]) => `${r.entry_uid ?? ''}|${r.setup_id ?? ''}|${r.section}`;
    if (new Set(rows.map(key)).size !== 1) throw new PlaybookError(400, 'ids: images must share one owner and section');
    const now = nowIso();
    const set = db.prepare('UPDATE playbook_images SET sort_order = ?, updated_at = ? WHERE id = ?');
    ids.forEach((id, i) => set.run(i, now, id));
    const o = ownerOf(rows[0]);
    touchOwner(db, o, now);
    return { owner: o, section: rows[0].section };
  })();
  return imagesOf(target.owner, target.section);
}
