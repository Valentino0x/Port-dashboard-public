/**
 * Playbook entries: a trade written up in the five-variable template (nine
 * markdown sections, each with its own screenshots), a process grade A/B/C,
 * good/bad tags from the Report Card's rc_tags, and an optional setup.
 *
 * An unlinked entry carries manual trade fields (symbol, direction, dates,
 * net P&L, R). From Phase 2, trade_key links it to a trade computed from the
 * stored fills: its symbol, direction, P&L, R, timeframe and session are then
 * read from the trade, and its grade, setup and tags live in the trade's
 * review (playbook_reviews, the one writer of both), written through
 * review-store.ts. The manual fields stay stored but are ignored while linked.
 * From Phase 3, Big Picture, Intraday Fundamentals and the TA sections can
 * start from that morning's checklist and chart (prefill.ts), and each entry
 * carries its session's regime. An entry is keyed by uid across computers.
 */
import crypto from 'crypto';
import { regimeByDate } from '../checklist/read';
import { REGIMES, type Regime } from '../checklist/types';
import { getDb } from '../db/schema';
import {
  bodyObject, cleanDate, cleanDateTime, cleanEnum, cleanId, cleanLine, cleanMarkdown, cleanNumber,
} from './fields';
import { freeUnusedBlobs, imagesOf } from './images';
import { prefillForEntry, type EntryPrefill } from './prefill';
import { tradeTagsOf, writeReviewRow, writeTradeTags } from './review-store';
import { setupExists } from './setups';
import { tickerMatches } from './trades';
import { getTradesByKey } from './trades-data';
import type { Trade } from './trade-types';
import {
  ENTRY_SECTIONS, imageUrl, nowIso, PlaybookError, sectionRankSql,
  type Direction, type EntryTimeframe, type Grade, type PlaybookEntry, type PlaybookEntrySummary, type PlaybookTag,
} from './types';

export const DEFAULT_TITLE = 'Untitled entry';
const TIMEFRAMES: readonly EntryTimeframe[] = ['intraday', 'swing'];
const GRADES: readonly Grade[] = ['A', 'B', 'C'];
const DIRECTIONS: readonly Direction[] = ['long', 'short'];
const MAX_TITLE = 200;
const MAX_TAGS = 100;

/**
 * The editable columns in a request body, cleaned; only keys present are
 * returned. uid, id, trade_key and the timestamps are never taken from a
 * body, and anything else (an echoed summary field) is ignored.
 */
export function cleanEntryFields(raw: unknown): Record<string, unknown> {
  const body = bodyObject(raw);
  const out: Record<string, unknown> = {};
  const has = (k: string) => k in body;
  if (has('title')) out.title = cleanLine('title', body.title, MAX_TITLE) ?? DEFAULT_TITLE;
  if (has('setup_id')) {
    const v = body.setup_id;
    if (v === null || v === undefined || v === '') out.setup_id = null;
    else {
      const id = cleanId('setup_id', v);
      if (!setupExists(id)) throw new PlaybookError(400, 'setup_id: no such setup');
      out.setup_id = id;
    }
  }
  if (has('timeframe')) out.timeframe = cleanEnum('timeframe', body.timeframe, TIMEFRAMES);
  if (has('session_date')) out.session_date = cleanDate('session_date', body.session_date);
  for (const f of ENTRY_SECTIONS) if (has(f)) out[f] = cleanMarkdown(f, body[f]);
  if (has('grade')) {
    const g = typeof body.grade === 'string' ? body.grade.trim().toUpperCase() : body.grade;
    out.grade = cleanEnum('grade', g, GRADES);
  }
  if (has('manual_symbol')) out.manual_symbol = cleanLine('manual_symbol', body.manual_symbol, 40)?.toUpperCase() ?? null;
  if (has('manual_direction')) out.manual_direction = cleanEnum('manual_direction', body.manual_direction, DIRECTIONS);
  if (has('manual_opened_on')) out.manual_opened_on = cleanDateTime('manual_opened_on', body.manual_opened_on);
  if (has('manual_closed_on')) out.manual_closed_on = cleanDateTime('manual_closed_on', body.manual_closed_on);
  if (has('manual_net_pnl')) out.manual_net_pnl = cleanNumber('manual_net_pnl', body.manual_net_pnl);
  if (has('manual_r')) out.manual_r = cleanNumber('manual_r', body.manual_r);
  return out;
}

// ── Reading ──

// A linked entry's grade and setup are its trade's review's (one writer: playbook_reviews).
const EFFECTIVE_SETUP = 'CASE WHEN e.trade_key IS NULL THEN e.setup_id ELSE pr.setup_id END';
const EFFECTIVE_GRADE = 'CASE WHEN e.trade_key IS NULL THEN e.grade ELSE pr.grade END';

const SUMMARY_SELECT = `
  SELECT e.uid, e.title, ${EFFECTIVE_SETUP} AS setup_id, s.name AS setup_name, s.active AS setup_active, e.timeframe, e.session_date,
         ${EFFECTIVE_GRADE} AS grade,
         e.manual_symbol AS symbol, e.manual_direction AS direction, e.manual_net_pnl AS net_pnl, e.manual_r AS r,
         e.trade_key, e.created_at, e.updated_at
  FROM playbook_entries e
  LEFT JOIN playbook_reviews pr ON pr.trade_key = e.trade_key
  LEFT JOIN rc_setups s ON s.id = ${EFFECTIVE_SETUP}`;

/** Newest session first; entries without a session date last. */
const ORDER = 'ORDER BY e.session_date IS NULL, e.session_date DESC, e.updated_at DESC, e.id DESC';

type SummaryRow = Omit<PlaybookEntrySummary, 'image_count' | 'cover_image_url' | 'tags' | 'regime'>;

/** Tags per entry: an unlinked entry's own, a linked entry's trade's. */
function tagsOf(rows: Pick<SummaryRow, 'uid' | 'trade_key'>[]): Map<string, PlaybookTag[]> {
  const own = entryTagsOf(rows.filter((r) => !r.trade_key).map((r) => r.uid));
  const linked = rows.filter((r) => r.trade_key);
  const trade = tradeTagsOf(linked.map((r) => r.trade_key!));
  for (const r of linked) own.set(r.uid, trade.get(r.trade_key!) ?? []);
  return own;
}

/** An entry's own tags, by kind then name (rc_tags' current name; the join's copy if it ever goes missing). */
function entryTagsOf(uids: string[]): Map<string, PlaybookTag[]> {
  const out = new Map<string, PlaybookTag[]>();
  if (!uids.length) return out;
  const rows = getDb().prepare(`
    SELECT et.entry_uid, et.tag_id AS id, COALESCE(t.name, et.tag_name) AS name, COALESCE(t.kind, et.tag_kind) AS kind
    FROM playbook_entry_tags et LEFT JOIN rc_tags t ON t.id = et.tag_id
    WHERE et.entry_uid IN (SELECT value FROM json_each(?))
    ORDER BY kind, name COLLATE NOCASE
  `).all(JSON.stringify(uids)) as Array<PlaybookTag & { entry_uid: string }>;
  for (const { entry_uid, ...tag } of rows) {
    const list = out.get(entry_uid) ?? [];
    list.push(tag);
    out.set(entry_uid, list);
  }
  return out;
}

/** Image count and cover (the first image by section order, then sort order) per entry. */
function coversOf(uids: string[]): Map<string, { count: number; cover: number }> {
  const out = new Map<string, { count: number; cover: number }>();
  if (!uids.length) return out;
  const rows = getDb().prepare(`
    SELECT entry_uid, id FROM playbook_images WHERE entry_uid IN (SELECT value FROM json_each(?))
    ORDER BY entry_uid, ${sectionRankSql('section')}, sort_order, id
  `).all(JSON.stringify(uids)) as Array<{ entry_uid: string; id: number }>;
  for (const r of rows) {
    const c = out.get(r.entry_uid);
    if (c) c.count += 1;
    else out.set(r.entry_uid, { count: 1, cover: r.id });
  }
  return out;
}

/** The trades linked entries point at (exact trade keys; a missing one is absent). */
function linkedTrades(rows: Pick<SummaryRow, 'trade_key'>[]): Map<string, Trade> {
  const keys = [...new Set(rows.map((r) => r.trade_key).filter((k): k is string => !!k))];
  return keys.length ? getTradesByKey(keys) : new Map();
}

function summaries(rows: SummaryRow[], trades = linkedTrades(rows)): PlaybookEntrySummary[] {
  const uids = rows.map((r) => r.uid);
  const tags = tagsOf(rows);
  const covers = coversOf(uids);
  const regimes = rows.length ? regimeByDate() : new Map<string, Regime>();
  return rows.map((r) => {
    const c = covers.get(r.uid);
    // A linked entry reads its trade's facts; a trade that is gone leaves the stored columns.
    const t = r.trade_key ? trades.get(r.trade_key) : undefined;
    const fromTrade = t
      ? { symbol: t.ticker, direction: t.direction, net_pnl: t.net, r: t.r, timeframe: t.timeframe, session_date: t.session }
      : {};
    const session = t ? t.session : r.session_date;
    return {
      ...r,
      ...fromTrade,
      setup_active: r.setup_id === null ? null : r.setup_active ? 1 : 0,
      image_count: c?.count ?? 0,
      cover_image_url: c ? imageUrl(c.cover) : null,
      tags: tags.get(r.uid) ?? [],
      // The session's daily checklist regime (Phase 3, C9).
      regime: session ? regimes.get(session) ?? null : null,
    };
  });
}

export interface EntryFilter {
  setup?: number | 'none';
  timeframe?: EntryTimeframe;
  grade?: Grade;
  ticker?: string;
  from?: string;
  to?: string;
  q?: string;
  /** The daily checklist's regime on session_date (Phase 3, C9); 'none' = no regime recorded. */
  regime?: Regime | 'none';
}

/** The list filters from a query string (each a single value; a bad one is a 400). */
export function cleanEntryFilter(query: Record<string, unknown>): EntryFilter {
  const one = (k: string): string | undefined => {
    const v = query[k];
    if (v === undefined || v === '') return undefined;
    if (typeof v !== 'string') throw new PlaybookError(400, `${k}: give it once`);
    return v;
  };
  const f: EntryFilter = {};
  const setup = one('setup');
  if (setup !== undefined) f.setup = setup === 'none' ? 'none' : cleanId('setup', setup);
  const tf = cleanEnum('timeframe', one('timeframe'), TIMEFRAMES);
  if (tf) f.timeframe = tf;
  const grade = cleanEnum('grade', one('grade')?.toUpperCase(), GRADES);
  if (grade) f.grade = grade;
  const ticker = cleanLine('ticker', one('ticker'), 40);
  if (ticker) f.ticker = ticker;
  const from = cleanDate('from', one('from'));
  if (from) f.from = from;
  const to = cleanDate('to', one('to'));
  if (to) f.to = to;
  const q = cleanLine('q', one('q'), 200);
  if (q) f.q = q;
  const regime = cleanEnum('regime', one('regime'), [...REGIMES, 'none'] as const);
  if (regime) f.regime = regime;
  return f;
}

/**
 * Entry summaries matching the filter, newest session first. Setup and grade
 * are the effective ones (a linked entry's review's). Ticker and timeframe
 * filter an unlinked entry's own columns in SQL and a linked entry on its
 * trade's values afterwards (tickerMatches; the trade's timeframe, which turns
 * 'swing' once an intraday trade is held overnight), or its own columns when
 * the trade is gone. from / to stay on session_date, which every writer that
 * sets or moves a trade_key keeps equal to the trade's session. regime is the
 * session's daily checklist regime ('none': no regime recorded that day).
 */
export function listEntries(filter: EntryFilter = {}): PlaybookEntrySummary[] {
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter.setup === 'none') where.push(`${EFFECTIVE_SETUP} IS NULL`);
  else if (filter.setup !== undefined) { where.push(`${EFFECTIVE_SETUP} = ?`); params.push(filter.setup); }
  if (filter.timeframe) { where.push('(e.trade_key IS NOT NULL OR e.timeframe = ?)'); params.push(filter.timeframe); }
  if (filter.grade) { where.push(`${EFFECTIVE_GRADE} = ?`); params.push(filter.grade); }
  if (filter.ticker) { where.push('(e.trade_key IS NOT NULL OR UPPER(e.manual_symbol) = UPPER(?))'); params.push(filter.ticker); }
  if (filter.from) { where.push('e.session_date >= ?'); params.push(filter.from); }
  if (filter.to) { where.push('e.session_date <= ?'); params.push(filter.to); }
  if (filter.q) {
    const like = `%${filter.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const cols = ['e.title', ...ENTRY_SECTIONS.map((s) => `e.${s}`)];
    where.push(`(${cols.map((c) => `${c} LIKE ? ESCAPE '\\'`).join(' OR ')})`);
    params.push(...cols.map(() => like));
  }
  let rows = getDb().prepare(`${SUMMARY_SELECT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ${ORDER}`).all(...params) as SummaryRow[];
  const trades = linkedTrades(rows);
  if (filter.ticker || filter.timeframe) {
    rows = rows.filter((r) => {
      if (!r.trade_key) return true;
      const t = trades.get(r.trade_key);
      if (filter.ticker && !(t ? tickerMatches(t, filter.ticker) : (r.symbol ?? '').toUpperCase() === filter.ticker.toUpperCase())) return false;
      if (filter.timeframe && (t ? t.timeframe : r.timeframe) !== filter.timeframe) return false;
      return true;
    });
  }
  const out = summaries(rows, trades);
  if (!filter.regime) return out;
  return out.filter((e) => (filter.regime === 'none' ? e.regime == null : e.regime === filter.regime));
}

export function getEntry(uid: string): PlaybookEntry | null {
  const db = getDb();
  const row = db.prepare(`${SUMMARY_SELECT} WHERE e.uid = ?`).get(uid) as SummaryRow | undefined;
  if (!row) return null;
  const full = db.prepare(`
    SELECT id, ${ENTRY_SECTIONS.join(', ')},
           manual_symbol, manual_direction, manual_opened_on, manual_closed_on, manual_net_pnl, manual_r
    FROM playbook_entries WHERE uid = ?
  `).get(uid) as Omit<PlaybookEntry, keyof PlaybookEntrySummary | 'images' | 'trade' | 'trade_missing'>;
  const trades = linkedTrades([row]);
  const t = row.trade_key ? trades.get(row.trade_key) ?? null : null;
  let trade: PlaybookEntry['trade'] = null;
  if (t) {
    const { legs: _legs, fills: _fills, deliveries: _deliveries, ...summary } = t;
    trade = summary;
  }
  return {
    ...summaries([row], trades)[0], ...full, images: imagesOf({ entry_uid: uid }),
    trade, trade_missing: row.trade_key != null && !t,
  };
}

// ── Writing ──

/** The sections a pre-fill (prefill.ts) may write. */
const PREFILL_SECTIONS = ['big_picture', 'intraday_fundamentals', 'ta_long', 'ta_short'] as const;

/**
 * A new entry (title defaults to 'Untitled entry'). With a session date, Big
 * Picture and Intraday Fundamentals start from that morning's checklist
 * (Phase 3, C2) unless the body names them; an explicit null stays null.
 */
export function createEntry(raw: unknown): PlaybookEntry {
  const fields: Record<string, unknown> = { title: DEFAULT_TITLE, ...cleanEntryFields(raw) };
  if (typeof fields.session_date === 'string') {
    const pre = prefillForEntry(fields.session_date, typeof fields.manual_symbol === 'string' ? fields.manual_symbol : null);
    for (const k of ['big_picture', 'intraday_fundamentals'] as const) {
      if (!(k in fields) && pre[k]) fields[k] = cleanMarkdown(k, pre[k]);
    }
  }
  const uid = crypto.randomUUID();
  const now = nowIso();
  const cols = ['uid', 'created_at', 'updated_at', ...Object.keys(fields)];
  getDb().prepare(`INSERT INTO playbook_entries (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
    .run(uid, now, now, ...Object.values(fields));
  return getEntry(uid)!;
}

/**
 * Insert an entry linked to a trade (the Phase 1 createEntry insert, :199-207, plus trade_key); returns it.
 * Only reviews.ts calls it (promote): cleanEntryFields never takes trade_key from a body.
 * The pre-filled sections (Phase 3: prefillForTrade) are optional.
 */
export function createEntryForTrade(
  fields: { title: string; session_date: string; timeframe: EntryTimeframe; trade_management: string } & EntryPrefill,
  tradeKey: string,
): PlaybookEntry {
  const uid = crypto.randomUUID();
  const now = nowIso();
  getDb().prepare(`
    INSERT INTO playbook_entries (uid, created_at, updated_at, title, session_date, timeframe, trade_management, trade_key,
      big_picture, intraday_fundamentals, ta_long, ta_short)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(uid, now, now, cleanLine('title', fields.title, MAX_TITLE) ?? DEFAULT_TITLE, fields.session_date, fields.timeframe,
    cleanMarkdown('trade_management', fields.trade_management), tradeKey,
    ...PREFILL_SECTIONS.map((k) => cleanMarkdown(k, fields[k] ?? null)));
  return getEntry(uid)!;
}

/**
 * Link: write the pre-filled sections the entry has empty (null or blank), in
 * the caller's transaction; the rest stay as written. A section whose text is
 * still exactly one of `written` (what the server pre-filled for the entry's
 * earlier date or trade, never touched since) counts as empty too: it is
 * replaced by this pre-fill, or cleared when this one has nothing for it,
 * since it describes another day. Text the trader changed is never replaced.
 */
export function fillEmptySections(uid: string, pre: EntryPrefill, written: EntryPrefill[] = []): void {
  const db = getDb();
  const cur = db.prepare(`SELECT ${PREFILL_SECTIONS.join(', ')} FROM playbook_entries WHERE uid = ?`).get(uid) as Record<string, string | null> | undefined;
  if (!cur) return;
  const next = new Map<(typeof PREFILL_SECTIONS)[number], string | null>();
  for (const k of PREFILL_SECTIONS) {
    const stored = cur[k] ?? null;
    const ours = stored != null && written.some((w) => w[k] != null && cleanMarkdown(k, w[k]) === stored);
    if (stored != null && stored.trim() && !ours) continue;
    const value = pre[k] ? cleanMarkdown(k, pre[k]) : null;
    if (value === stored || (value == null && !ours)) continue;
    next.set(k, value);
  }
  if (!next.size) return;
  const cols = [...next.keys()];
  db.prepare(`UPDATE playbook_entries SET ${[...cols.map((c) => `${c} = ?`), 'updated_at = ?'].join(', ')} WHERE uid = ?`)
    .run(...cols.map((k) => next.get(k)!), nowIso(), uid);
}

/** Set or clear an entry's link and the columns that go with it, in one UPDATE (sets updated_at). 404 for an unknown uid. */
export function setEntryLink(uid: string, patch: {
  trade_key: string | null; session_date?: string | null; timeframe?: EntryTimeframe | null;
  grade?: Grade | null; setup_id?: number | null;
}): void {
  const cols: string[] = ['trade_key'];
  const params: unknown[] = [patch.trade_key];
  for (const c of ['session_date', 'timeframe', 'grade', 'setup_id'] as const) {
    if (patch[c] !== undefined) { cols.push(c); params.push(patch[c]); }
  }
  const info = getDb().prepare(`UPDATE playbook_entries SET ${[...cols.map((c) => `${c} = ?`), 'updated_at = ?'].join(', ')} WHERE uid = ?`)
    .run(...params, nowIso(), uid);
  if (info.changes === 0) throw new PlaybookError(404, 'entry not found');
}

/** Replace an entry's own tags by id (the setEntryTags body without the 404/400 wrapping); for unlink's copy-back. */
export function writeEntryTags(uid: string, tagIds: number[]): void {
  const db = getDb();
  const tags = db.prepare('SELECT id, name, kind FROM rc_tags WHERE id IN (SELECT value FROM json_each(?))')
    .all(JSON.stringify([...new Set(tagIds)])) as PlaybookTag[];
  db.prepare('DELETE FROM playbook_entry_tags WHERE entry_uid = ?').run(uid);
  const insert = db.prepare('INSERT INTO playbook_entry_tags (entry_uid, tag_id, tag_name, tag_kind) VALUES (?, ?, ?, ?)');
  for (const t of tags) insert.run(uid, t.id, t.name, t.kind);
}

const linkOf = (uid: string) =>
  getDb().prepare('SELECT trade_key FROM playbook_entries WHERE uid = ?').get(uid) as { trade_key: string | null } | undefined;

/**
 * Change the fields given; every save sets updated_at. A linked entry's grade
 * and setup go to its trade's review, and a timeframe or session date sent for
 * it is ignored (both follow the trade).
 */
export function updateEntry(uid: string, raw: unknown): PlaybookEntry {
  const fields = cleanEntryFields(raw);
  const db = getDb();
  db.transaction(() => {
    const link = linkOf(uid);
    if (!link) throw new PlaybookError(404, 'entry not found');
    if (link.trade_key) {
      const patch: { grade?: Grade | null; setup_id?: number | null } = {};
      if ('grade' in fields) patch.grade = fields.grade as Grade | null;
      if ('setup_id' in fields) patch.setup_id = fields.setup_id as number | null;
      for (const k of ['grade', 'setup_id', 'timeframe', 'session_date']) delete fields[k];
      if (Object.keys(patch).length) writeReviewRow(link.trade_key, patch, db);
    }
    const cols = Object.keys(fields);
    db.prepare(`UPDATE playbook_entries SET ${[...cols.map((c) => `${c} = ?`), 'updated_at = ?'].join(', ')} WHERE uid = ?`)
      .run(...Object.values(fields), nowIso(), uid);
  })();
  return getEntry(uid)!;
}

/**
 * Delete an entry with its images and tags, freeing blobs no other image uses.
 * A linked entry's trade stays reviewed (a 'promoted' review becomes
 * 'reviewed'). False when there's no such entry.
 */
export function deleteEntry(uid: string): boolean {
  const db = getDb();
  return db.transaction(() => {
    const link = linkOf(uid);
    // The cascade would remove the rows too; the blobs they used are collected first.
    const shas = db.prepare('SELECT DISTINCT sha256 FROM playbook_images WHERE entry_uid = ?').pluck().all(uid) as string[];
    db.prepare('DELETE FROM playbook_images WHERE entry_uid = ?').run(uid);
    db.prepare('DELETE FROM playbook_entry_tags WHERE entry_uid = ?').run(uid);
    const gone = db.prepare('DELETE FROM playbook_entries WHERE uid = ?').run(uid).changes > 0;
    freeUnusedBlobs(db, shas);
    if (gone && link?.trade_key) {
      const status = db.prepare('SELECT status FROM playbook_reviews WHERE trade_key = ?').pluck().get(link.trade_key);
      if (status === 'promoted') writeReviewRow(link.trade_key, { status: 'reviewed' }, db);
    }
    return gone;
  })();
}

/** Replace an entry's tags with `tag_ids` (rc_tags ids), copying each tag's name and kind into the join; a linked entry's go to its trade. */
export function setEntryTags(uid: string, raw: unknown): PlaybookTag[] {
  const ids = bodyObject(raw).tag_ids;
  if (!Array.isArray(ids)) throw new PlaybookError(400, 'tag_ids: a list of tag ids required');
  if (ids.length > MAX_TAGS) throw new PlaybookError(400, `tag_ids: at most ${MAX_TAGS}`);
  const wanted = [...new Set(ids.map((v) => cleanId('tag_ids', v)))];
  const db = getDb();
  let tradeKey: string | null = null;
  db.transaction(() => {
    const link = linkOf(uid);
    if (!link) throw new PlaybookError(404, 'entry not found');
    tradeKey = link.trade_key;
    if (tradeKey) writeTradeTags(tradeKey, wanted, db);
    else {
      const tags = db.prepare('SELECT id, name, kind FROM rc_tags WHERE id IN (SELECT value FROM json_each(?))')
        .all(JSON.stringify(wanted)) as PlaybookTag[];
      if (tags.length !== wanted.length) throw new PlaybookError(400, 'tag_ids: unknown tag');
      db.prepare('DELETE FROM playbook_entry_tags WHERE entry_uid = ?').run(uid);
      const insert = db.prepare('INSERT INTO playbook_entry_tags (entry_uid, tag_id, tag_name, tag_kind) VALUES (?, ?, ?, ?)');
      for (const t of tags) insert.run(uid, t.id, t.name, t.kind);
    }
    db.prepare('UPDATE playbook_entries SET updated_at = ? WHERE uid = ?').run(nowIso(), uid);
  })();
  return tagsOf([{ uid, trade_key: tradeKey }]).get(uid) ?? [];
}

/** Entries and trades using a tag (the Report Card refuses to delete a tag in use). */
export function tagUses(tagId: number): number {
  const db = getDb();
  return (db.prepare('SELECT COUNT(*) FROM playbook_entry_tags WHERE tag_id = ?').pluck().get(tagId) as number)
    + (db.prepare('SELECT COUNT(*) FROM playbook_trade_tags WHERE tag_id = ?').pluck().get(tagId) as number);
}
