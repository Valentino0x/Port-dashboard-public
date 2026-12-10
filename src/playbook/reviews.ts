/**
 * Playbook Phase 2: the writes on trades. A trade's review (status, process
 * grade, setup, planned stop / target / typed risk, note, tags); promoting a
 * trade to a Playbook entry; linking and unlinking an entry; dismissing in
 * bulk; the hand-made spread merges and splits; and re-attaching a review
 * whose trade key changed (an orphan). One transaction each. The review is
 * the one writer of a linked entry's grade and setup, and every linked
 * entry's trade_key has a review row.
 *
 * Journaling only: nothing here places, changes or cancels an order.
 */
import { getDb } from '../db/schema';
import { createEntryForTrade, fillEmptySections, getEntry, setEntryLink, writeEntryTags } from './entries';
import { bodyObject, cleanDate, cleanEnum, cleanId, cleanLine, cleanMarkdown, cleanNumber } from './fields';
import { prefillForEntry, prefillForTrade } from './prefill';
import { deleteReviewRow, moveReview, writeReviewRow, writeTradeTags, type ReviewRowPatch } from './review-store';
import { setupExists } from './setups';
import { fillTimelineMarkdown } from './trades';
import { getTrade, invalidateTradeBook, listTrades } from './trades-data';
import type { ReviewStatus, Trade, TradeSummary } from './trade-types';
import { nowIso, PlaybookError, type Grade, type PlaybookEntry } from './types';

const GRADES: readonly Grade[] = ['A', 'B', 'C'];
const STATUSES: readonly ReviewStatus[] = ['inbox', 'reviewed', 'dismissed', 'promoted'];
const MAX_TITLE = 200;
const MAX_KEYS = 10_000;

const entryOf = (key: string) =>
  getDb().prepare('SELECT uid FROM playbook_entries WHERE trade_key = ?').pluck().get(key) as string | undefined;
const hasReview = (key: string) => getDb().prepare('SELECT 1 FROM playbook_reviews WHERE trade_key = ?').get(key) !== undefined;

function keyField(field: string, v: unknown): string {
  if (typeof v !== 'string' || !v.trim()) throw new PlaybookError(400, `${field}: a trade key`);
  return v;
}

/** The trade a key names exactly: 404 when there is none, 409 { trade_key } for a leg that isn't its trade's anchor. */
function tradeAt(key: string): Trade {
  const t = getTrade(key, { marks: null });
  if (!t) throw new PlaybookError(404, 'trade not found');
  if (t.key !== key) throw new PlaybookError(409, 'that is a leg of another trade; use its trade key', { trade_key: t.key });
  return t;
}

/** Every trade summary (pages of listTrades). */
function allTrades(q: { status?: 'open' | 'closed' } = {}): TradeSummary[] {
  const out: TradeSummary[] = [];
  for (let offset = 0; ; offset += 2000) {
    const page = listTrades({ ...q, sort: 'oldest', limit: 2000, offset });
    out.push(...page.trades);
    if (offset + page.trades.length >= page.total || page.trades.length === 0) return out;
  }
}

/** A write that changes playbook_leg_links: one transaction, and the memoized book dropped whatever happens. */
function linkWrite<T>(fn: () => T): T {
  try {
    return getDb().transaction(fn)();
  } finally {
    invalidateTradeBook();
  }
}

function upsertLink(episode: string, anchor: string, now: string): void {
  getDb().prepare(`
    INSERT INTO playbook_leg_links (episode_key, anchor_key, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(episode_key) DO UPDATE SET anchor_key = excluded.anchor_key, updated_at = excluded.updated_at
  `).run(episode, anchor, now);
}

const byOpen = (a: { opened_at: string; key: string }, b: { opened_at: string; key: string }) =>
  a.opened_at.localeCompare(b.opened_at) || a.key.localeCompare(b.key);

// ── The review ──

/**
 * Change the review fields present (a partial body). The key must be a
 * trade's key. 'promoted' comes only from promoting, and a status can't be
 * set while an entry is linked. A planned stop is the traded instrument's
 * price (an option's premium); a typed risk $ overrides it.
 */
export function upsertReview(key: string, raw: unknown): Trade {
  const body = bodyObject(raw);
  const db = getDb();
  return db.transaction(() => {
    const t = tradeAt(key);
    const patch: ReviewRowPatch = { session: t.session };
    if ('status' in body) {
      if (body.status === 'promoted') throw new PlaybookError(400, 'status: promote the trade to make it an entry');
      const status = cleanEnum('status', body.status, STATUSES);
      if (!status) throw new PlaybookError(400, 'status: must be one of inbox, reviewed, dismissed');
      if (entryOf(t.key)) throw new PlaybookError(409, 'linked to a Playbook entry; unlink it to change its status');
      patch.status = status;
    }
    if ('grade' in body) {
      const g = typeof body.grade === 'string' ? body.grade.trim().toUpperCase() : body.grade;
      patch.grade = cleanEnum('grade', g, GRADES);
    }
    if ('setup_id' in body) {
      const v = body.setup_id;
      if (v === null || v === undefined || v === '') patch.setup_id = null;
      else {
        const id = cleanId('setup_id', v);
        if (!setupExists(id)) throw new PlaybookError(400, 'setup_id: no such setup');
        patch.setup_id = id;
      }
    }
    if ('planned_stop' in body) {
      patch.planned_stop = cleanNumber('planned_stop', body.planned_stop);
      patch.stop_source = patch.planned_stop == null ? null : 'review';
    }
    if ('planned_target' in body) patch.planned_target = cleanNumber('planned_target', body.planned_target);
    if ('planned_risk_usd' in body) {
      const v = cleanNumber('planned_risk_usd', body.planned_risk_usd);
      if (v != null && !(v > 0)) throw new PlaybookError(400, 'planned_risk_usd: must be more than 0, or null');
      patch.planned_risk_usd = v;
    }
    if ('note' in body) patch.note = cleanMarkdown('note', body.note);
    let tagIds: number[] | null = null;
    if ('tag_ids' in body) {
      if (!Array.isArray(body.tag_ids)) throw new PlaybookError(400, 'tag_ids: a list of tag ids required');
      tagIds = body.tag_ids.map((v) => cleanId('tag_ids', v));
    }
    writeReviewRow(t.key, patch, db);
    if (tagIds) writeTradeTags(t.key, tagIds, db);
    return getTrade(t.key, { marks: null })!;
  })();
}

/** Remove a review and its tags (orphans, resets). 409 while an entry links the key. False when there is none. */
export function deleteReview(key: string): boolean {
  const db = getDb();
  return db.transaction(() => {
    if (entryOf(key)) throw new PlaybookError(409, 'linked to a Playbook entry; unlink or delete the entry first');
    return deleteReviewRow(key, db);
  })();
}

/**
 * Dismiss trades: `{ keys }` or `{ closed_before: 'YYYY-MM-DD' }` (every
 * closed trade with close_session before it). Only trades with no review or
 * one still in the inbox change: a reviewed or promoted trade never does.
 */
export function dismissTrades(raw: unknown): { dismissed: number } {
  const body = bodyObject(raw);
  const hasKeys = body.keys !== undefined;
  const hasBefore = body.closed_before !== undefined;
  if (hasKeys === hasBefore) throw new PlaybookError(400, 'give exactly one of keys or closed_before');
  const db = getDb();
  return db.transaction(() => {
    let targets: TradeSummary[];
    if (hasKeys) {
      const keys = body.keys;
      if (!Array.isArray(keys) || keys.some((k) => typeof k !== 'string' || !k)) throw new PlaybookError(400, 'keys: a list of trade keys');
      if (keys.length > MAX_KEYS) throw new PlaybookError(400, `keys: at most ${MAX_KEYS}`);
      const all = new Map(allTrades().map((t) => [t.key, t]));
      const picked = new Map<string, TradeSummary>();
      for (const k of keys as string[]) {
        // A leg key stands for its trade.
        const t = all.get(k) ?? (() => { const x = getTrade(k); return x ? all.get(x.key) : undefined; })();
        if (!t) throw new PlaybookError(400, `keys: no trade ${k}`);
        picked.set(t.key, t);
      }
      targets = [...picked.values()];
    } else {
      const before = cleanDate('closed_before', body.closed_before);
      if (!before) throw new PlaybookError(400, 'closed_before: must be YYYY-MM-DD');
      targets = allTrades({ status: 'closed' }).filter((t) => (t.close_session ?? '') < before);
    }
    let dismissed = 0;
    for (const t of targets) {
      if (t.review && t.review.status !== 'inbox') continue;
      writeReviewRow(t.key, { status: 'dismissed', session: t.session }, db);
      dismissed++;
    }
    return { dismissed };
  })();
}

// ── Entries ──

/**
 * `${display} ${direction} ${session}`, its display cut with '…' to fit an
 * entry title (a hand-merged trade of many option legs can run past it). Only
 * a title the caller typed is refused for its length.
 */
function defaultTitle(t: Trade): string {
  const tail = ` ${t.direction} ${t.session}`;
  const display = t.display.trim().replace(/\s+/g, ' ');
  const room = MAX_TITLE - tail.length;
  return `${display.length > room ? `${display.slice(0, room - 1).trimEnd()}…` : display}${tail}`;
}

/**
 * Make a Playbook entry from a trade (open trades too): titled, dated and
 * timed from the trade, Trade Management pre-filled with the fill timeline,
 * and (Phase 3, C2) Big Picture, Intraday Fundamentals and TA from that
 * morning's checklist and the daily chart (prefill.ts). Its grade and setup
 * live in the review, which becomes 'promoted'.
 */
export function promoteTrade(key: string, raw: unknown): PlaybookEntry {
  const body = bodyObject(raw);
  const title = cleanLine('title', body.title, MAX_TITLE);
  const db = getDb();
  return db.transaction(() => {
    const t = tradeAt(key);
    const linked = entryOf(t.key);
    if (linked) throw new PlaybookError(409, 'this trade already has a Playbook entry', { entry_uid: linked });
    writeReviewRow(t.key, { status: 'promoted', session: t.session }, db);
    const fresh = getTrade(t.key, { marks: null })!;
    return createEntryForTrade({
      ...prefillForTrade(fresh),
      title: title ?? defaultTitle(fresh),
      session_date: fresh.session,
      timeframe: fresh.timeframe,
      trade_management: fillTimelineMarkdown(fresh),
    }, fresh.key);
  })();
}

interface EntryRow { uid: string; trade_key: string | null; grade: Grade | null; setup_id: number | null }
const entryRow = (uid: string) =>
  getDb().prepare('SELECT uid, trade_key, grade, setup_id FROM playbook_entries WHERE uid = ?').get(uid) as EntryRow | undefined;

/** Unlink: the review's grade and setup and the trade's tags go back into the entry, with the trade's timeframe and session. */
function unlinkEntry(uid: string, key: string): void {
  const db = getDb();
  const review = db.prepare('SELECT grade, setup_id, status FROM playbook_reviews WHERE trade_key = ?').get(key) as
    { grade: Grade | null; setup_id: number | null; status: ReviewStatus } | undefined;
  const tagIds = db.prepare('SELECT tag_id FROM playbook_trade_tags WHERE trade_key = ?').pluck().all(key) as number[];
  const t = getTrade(key, { marks: null });
  const exact = t && t.key === key ? t : null;
  writeEntryTags(uid, tagIds);
  setEntryLink(uid, {
    trade_key: null,
    grade: review?.grade ?? null,
    setup_id: review?.setup_id ?? null,
    ...(exact ? { timeframe: exact.timeframe, session_date: exact.session } : {}),
  });
  if (review?.status === 'promoted') writeReviewRow(key, { status: 'reviewed', ...(exact ? { session: exact.session } : {}) }, db);
}

/**
 * Link an entry to a trade (`{ trade_key, prefer? }`) or unlink it
 * (`trade_key: null`). Linking moves the entry's grade, setup and tags into
 * the trade's review; when both hold a grade or setup and they differ, the
 * caller chooses with `prefer` (else 409 with both values). Unlinking copies
 * them back. Linking also fills the pre-fill sections (prefill.ts) the entry
 * has left empty, and replaces a pre-fill the server wrote for another day that
 * is still untouched; nothing the trader has written is replaced.
 */
export function linkEntryTrade(uid: string, raw: unknown): PlaybookEntry {
  const body = bodyObject(raw);
  if (!('trade_key' in body)) throw new PlaybookError(400, 'trade_key: a trade key, or null to unlink');
  const to = body.trade_key === null ? null : keyField('trade_key', body.trade_key);
  const prefer = cleanEnum('prefer', body.prefer, ['entry', 'review'] as const);
  const db = getDb();
  return db.transaction(() => {
    let entry = entryRow(uid);
    if (!entry) throw new PlaybookError(404, 'entry not found');
    if (to === null) {
      if (entry.trade_key) unlinkEntry(uid, entry.trade_key);
      return getEntry(uid)!;
    }
    const t = tradeAt(to);
    const other = entryOf(t.key);
    if (other && other !== uid) throw new PlaybookError(409, 'another Playbook entry is linked to this trade', { entry_uid: other });
    if (entry.trade_key === t.key) return getEntry(uid)!;
    // What the server pre-filled before this link (createEntry for the entry's own date and
    // symbol, or the link to an earlier trade): still untouched, it describes another day.
    const was = getDb().prepare('SELECT session_date, manual_symbol FROM playbook_entries WHERE uid = ?').get(uid) as
      { session_date: string | null; manual_symbol: string | null };
    const written = [prefillForEntry(was.session_date, was.manual_symbol)];
    if (entry.trade_key) {
      const prev = getTrade(entry.trade_key, { marks: null });
      if (prev) written.push(prefillForTrade(prev));
    }
    if (entry.trade_key) {
      unlinkEntry(uid, entry.trade_key);
      entry = entryRow(uid)!;
    }
    const review = t.review;
    const conflict: { grade?: [Grade, Grade]; setup_id?: [number, number] } = {};
    if (entry.grade != null && review?.grade != null && entry.grade !== review.grade) conflict.grade = [entry.grade, review.grade];
    if (entry.setup_id != null && review?.setup_id != null && entry.setup_id !== review.setup_id) conflict.setup_id = [entry.setup_id, review.setup_id];
    if (Object.keys(conflict).length && !prefer) {
      throw new PlaybookError(409, "the entry and the trade's review disagree; choose which to keep", { conflict });
    }
    const pick = <T>(e: T | null, r: T | null): T | null => (prefer === 'entry' ? (e ?? r) : (r ?? e));
    writeReviewRow(t.key, {
      grade: pick(entry.grade, review?.grade ?? null),
      setup_id: pick(entry.setup_id, review?.setup_id ?? null),
      status: 'promoted',
      session: t.session,
    }, db);
    const own = db.prepare('SELECT tag_id FROM playbook_entry_tags WHERE entry_uid = ?').pluck().all(uid) as number[];
    if (own.length) {
      const theirs = db.prepare('SELECT tag_id FROM playbook_trade_tags WHERE trade_key = ?').pluck().all(t.key) as number[];
      writeTradeTags(t.key, [...new Set([...theirs, ...own])], db);
    }
    writeEntryTags(uid, []);
    setEntryLink(uid, { trade_key: t.key, session_date: t.session, timeframe: t.timeframe, grade: null, setup_id: null });
    fillEmptySections(uid, prefillForTrade(t), written);
    return getEntry(uid)!;
  })();
}

// ── Spread grouping by hand ──

function legKeysField(raw: unknown): string[] {
  const keys = bodyObject(raw).keys;
  if (!Array.isArray(keys) || keys.length < 2 || keys.some((k) => typeof k !== 'string' || !k)) {
    throw new PlaybookError(400, 'keys: two or more trade or leg keys');
  }
  return keys as string[];
}

/**
 * Merge trades (by trade or leg keys) of one account and underlying into one:
 * each leg of the others is linked to the earliest trade's key, which keeps
 * the single review or entry any of them had (409 { keys } when more do).
 */
export function mergeLegs(raw: unknown): Trade {
  const keys = legKeysField(raw);
  const db = getDb();
  return linkWrite(() => {
    const trades = new Map<string, Trade>();
    for (const k of keys) {
      const t = getTrade(k, { marks: null });
      if (!t) throw new PlaybookError(400, `keys: no trade or leg ${k}`);
      trades.set(t.key, t);
    }
    const list = [...trades.values()];
    if (list.length < 2) throw new PlaybookError(400, 'keys: name at least two different trades');
    if (new Set(list.map((t) => t.account_id)).size > 1 || new Set(list.map((t) => t.underlying)).size > 1) {
      throw new PlaybookError(400, 'keys: the trades must share an account and an underlying');
    }
    const holding = list.filter((t) => t.review || t.entry_uid);
    if (holding.length > 1) {
      throw new PlaybookError(409, 'more than one of these trades has a review or an entry', { keys: holding.map((t) => t.key) });
    }
    const target = [...list].sort(byOpen)[0];
    const now = nowIso();
    for (const t of list) if (t.key !== target.key) for (const l of t.legs) upsertLink(l.key, target.key, now);
    invalidateTradeBook();
    const merged = getTrade(target.key, { marks: null })!;
    // Exactly the legs named: a merge that pulled in (or left out) another trade's leg would strand its review.
    const named = new Set(list.flatMap((t) => t.legs.map((l) => l.key)));
    if (merged.key !== target.key || merged.legs.length !== named.size || merged.legs.some((l) => !named.has(l.key))) {
      throw new PlaybookError(409, 'that merge would also move legs of other trades; nothing was changed');
    }
    if (holding[0] && holding[0].key !== merged.key) moveReview(holding[0].key, merged.key, merged.session, db);
    return getTrade(merged.key, { marks: null })!;
  });
}

/**
 * Take one leg out of its trade (`{ leg_key }`). Rows anchored at it move to
 * the remainder's earliest leg first, so the remainder stays one trade; when
 * the leg was the trade's anchor, its review and entry move to the remainder.
 */
export function splitLeg(raw: unknown): { trades: Trade[] } {
  const legKey = keyField('leg_key', bodyObject(raw).leg_key);
  const db = getDb();
  return linkWrite(() => {
    const t = getTrade(legKey, { marks: null });
    if (!t || !t.legs.some((l) => l.key === legKey)) throw new PlaybookError(400, 'leg_key: not a leg of any trade');
    if (t.legs.length < 2) throw new PlaybookError(400, 'leg_key: its trade has only this leg');
    const others = t.legs.filter((l) => l.key !== legKey).sort(byOpen);
    const rest = others[0].key;
    const now = nowIso();
    db.prepare('UPDATE playbook_leg_links SET anchor_key = ?, updated_at = ? WHERE anchor_key = ?').run(rest, now, legKey);
    db.prepare('DELETE FROM playbook_leg_links WHERE episode_key = ? AND anchor_key = ?').run(rest, rest);
    upsertLink(legKey, 'solo', now);
    invalidateTradeBook();
    if (t.key === legKey && (hasReview(legKey) || entryOf(legKey))) {
      // The review was about the whole trade: it stays with what remains of it.
      const remainder = getTrade(rest, { marks: null })!;
      moveReview(legKey, remainder.key, remainder.session, db);
    }
    const split = getTrade(legKey, { marks: null })!;
    const remainders = new Map<string, Trade>();
    for (const l of others) {
      const x = getTrade(l.key, { marks: null });
      if (x) remainders.set(x.key, x);
    }
    return { trades: [split, ...[...remainders.values()].sort((a, b) => a.key.localeCompare(b.key))] };
  });
}

/**
 * Restore automatic grouping (`{ leg_key }`). A leg key: its own row and
 * every row anchored at it go. A trade key ("Restore automatic grouping"):
 * every row touching any of the trade's legs goes, so the trade's hand
 * merges dissolve even where a split re-anchored them to another of its
 * legs. Then a review or entry left on a key that is no longer a trade's
 * moves to the trade now holding that leg, when that trade has none of its
 * own; otherwise it is listed as an orphan.
 */
export function resetLeg(raw: unknown): { trade: Trade } {
  const legKey = keyField('leg_key', bodyObject(raw).leg_key);
  const db = getDb();
  return linkWrite(() => {
    const before = getTrade(legKey, { marks: null });
    if (!before) throw new PlaybookError(404, 'leg not found');
    const own = before.key === legKey ? before.legs.map((l) => l.key) : [legKey];
    const del = db.prepare('DELETE FROM playbook_leg_links WHERE episode_key = ? OR anchor_key = ?');
    for (const k of own) del.run(k, k);
    invalidateTradeBook();
    const after = getTrade(legKey, { marks: null })!;
    for (const k of new Set([legKey, ...before.legs.map((l) => l.key), ...after.legs.map((l) => l.key)])) {
      if (!hasReview(k) && !entryOf(k)) continue;
      const holder = getTrade(k, { marks: null });
      if (!holder || holder.key === k || holder.review || holder.entry_uid) continue;
      moveReview(k, holder.key, holder.session, db);
    }
    return { trade: getTrade(legKey, { marks: null })! };
  });
}

/** Attach an orphan review (and its tags and linked entry) to a trade that has none (`{ trade_key }`). */
export function rekeyReview(key: string, raw: unknown): Trade {
  const to = keyField('trade_key', bodyObject(raw).trade_key);
  const db = getDb();
  return db.transaction(() => {
    if (!hasReview(key)) throw new PlaybookError(404, 'review not found');
    const current = getTrade(key, { marks: null });
    if (current && current.key === key) {
      throw new PlaybookError(409, "this review's trade still exists; it is not an orphan", { trade_key: key });
    }
    const target = getTrade(to, { marks: null });
    if (!target || target.key !== to) throw new PlaybookError(404, 'trade not found');
    if (target.review || target.entry_uid) throw new PlaybookError(409, 'that trade already has a review or a linked entry');
    moveReview(key, to, target.session, db);
    return getTrade(to, { marks: null })!;
  })();
}
