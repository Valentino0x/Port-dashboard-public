/**
 * Merging a session the server sent into the one on screen. Responses can
 * land out of order (a reload started before an edit answers after it), so
 * each part keeps whichever copy is newer by its own stamp: the trader's
 * columns by `updated_at`, the readings by `auto_at` / `refreshed_at`. Pure,
 * so tests/checklist-ui.test.ts checks it.
 */
import type { ItemView, SessionSummary, SessionView, SipPatch, SipRow } from './types';

/** a is strictly newer than b (UTC ISO strings sort as times; null is oldest). */
const newer = (a: string | null | undefined, b: string | null | undefined): boolean => (a ?? '') > (b ?? '');

export function mergeItem(prev: ItemView, next: ItemView): ItemView {
  const trader = newer(prev.updated_at, next.updated_at) ? prev : next;
  const reading = newer(prev.auto_at, next.auto_at) ? prev : next;
  return {
    ...next,
    user_value: trader.user_value, note: trader.note, checked_at: trader.checked_at, updated_at: trader.updated_at,
    auto: reading.auto, auto_at: reading.auto_at,
  };
}

export function mergeSip(prev: SipRow, next: SipRow): SipRow {
  const trader = newer(prev.updated_at, next.updated_at) ? prev : next;
  const auto = newer(prev.auto_at, next.auto_at) ? prev : next;
  return {
    ...trader,
    last: auto.last, gap_pct: auto.gap_pct, rvol: auto.rvol, auto_note: auto.auto_note, auto_at: auto.auto_at, levels_auto: auto.levels_auto,
  };
}

const STATUS_ORDER: Record<SipRow['status'], number> = { active: 0, suggested: 1, dismissed: 2 };

/** The server's order: active by sort_order, then suggested, then dismissed. */
export function sortSip(rows: SipRow[]): SipRow[] {
  return [...rows].sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || a.sort_order - b.sort_order);
}

const progressOf = (sections: SessionView['sections']) => {
  let checked = 0;
  let total = 0;
  for (const s of sections) for (const i of s.items) { total++; if (i.checked_at) checked++; }
  return { checked, total };
};

/** `next` merged into `prev` (the same session); another session replaces it. */
export function mergeSession(prev: SessionView | null, next: SessionView): SessionView {
  if (!prev || prev.id !== next.id) return next;
  const own = newer(prev.updated_at, next.updated_at) ? prev : next;
  const read = newer(prev.refreshed_at, next.refreshed_at) ? prev : next;
  const prevItems = new Map(prev.sections.flatMap((s) => s.items).map((i) => [i.item_key, i]));
  const sections = next.sections.map((s) => ({
    ...s,
    items: s.items.map((i) => {
      const p = prevItems.get(i.item_key);
      return p ? mergeItem(p, i) : i;
    }),
  }));
  const prevSip = new Map(prev.sip.map((r) => [r.uid, r]));
  const sip = sortSip(next.sip.map((r) => {
    const p = prevSip.get(r.uid);
    return p ? mergeSip(p, r) : r;
  }));
  return {
    ...next,
    updated_at: own.updated_at, locked_at: own.locked_at, unlocked_at: own.unlocked_at, editable: own.editable,
    user_bias: own.user_bias, user_conviction: own.user_conviction, game_plan: own.game_plan, ai: own.ai, review: own.review,
    sip_warning: own.sip_warning,
    refreshed_at: read.refreshed_at, refreshing: read.refreshing,
    sections, sip, progress: progressOf(sections),
  };
}

/** One item's PUT answer applied to the session. */
export function applyItem(s: SessionView, item: ItemView): SessionView {
  let found = false;
  const sections = s.sections.map((sec) => ({
    ...sec,
    items: sec.items.map((i) => {
      if (i.item_key !== item.item_key) return i;
      found = true;
      return mergeItem(i, item);
    }),
  }));
  if (!found) {
    // A row the view didn't have yet (an item enabled today): into its section, by sort order.
    for (const sec of sections) {
      if (sec.section !== item.section) continue;
      sec.items = [...sec.items, item].sort((a, b) => a.sort_order - b.sort_order);
    }
  }
  return { ...s, sections, progress: progressOf(sections) };
}

/** Stocks in Play rows the server answered (a write, the new order), merged in by uid. */
export function applySipRows(s: SessionView, rows: SipRow[]): SessionView {
  const byUid = new Map(rows.map((r) => [r.uid, r]));
  const merged = s.sip.map((r) => {
    const n = byUid.get(r.uid);
    if (!n) return r;
    byUid.delete(r.uid);
    return mergeSip(r, n);
  });
  return { ...s, sip: sortSip([...merged, ...byUid.values()]) };
}

/** A hand-added row deleted. */
export const removeSipRow = (s: SessionView, uid: string): SessionView => ({ ...s, sip: s.sip.filter((r) => r.uid !== uid) });

/**
 * An edit of an active Stocks in Play row that can change the A-list count.
 * The warning over the limit (`sip_warning`) is the server's alone (its rule,
 * its aListMax), so after one the view reads the session again instead of
 * waiting for the WS 'sip' message; so does adding, accepting, dismissing or
 * removing a row (StocksInPlayTable).
 */
export const sipPatchMovesAList = (p: SipPatch): boolean => 'a_list' in p;

/** A full view as the session list summarises it (GET /api/checklist/sessions). */
export function summaryOf(v: SessionView): SessionSummary {
  return {
    id: v.id, kind: v.kind, session_date: v.session_date, user_bias: v.user_bias, user_conviction: v.user_conviction,
    ai_bias: v.ai?.bias ?? null, locked_at: v.locked_at, review_bias_correct: v.review.bias_correct, review_ai_correct: v.review.ai_correct,
  };
}

type Slots = { daily: SessionView | null; weekly: SessionView | null };

/**
 * The session being worked in that a fresh /today answer moved past (the
 * daily at midnight ET, the weekly at Sunday 18:00): it stays on screen as a
 * past session, so a post-close review being typed isn't pulled away. Null
 * when that session is still current, or isn't in either slot.
 */
export function carriedOver(before: Slots, after: Slots, workingId: number | null): SessionView | null {
  if (workingId == null) return null;
  for (const k of ['daily', 'weekly'] as const) {
    const old = before[k];
    if (old && old.id === workingId && after[k]?.id !== old.id) return old;
  }
  return null;
}

/** A past session on screen, and how it got there. */
export interface PastSlot {
  view: SessionView;
  /** True: carried over while being worked in (carriedOver). False: opened from the previous-day link. */
  carried: boolean;
}

/** The last key press, click or typing inside a session on screen (ms since the epoch). */
export interface Activity { sessionId: number; at: number }

/**
 * How long after the last key press, click or typing in a session it still
 * counts as being worked in. A field saves 800 ms after typing stops, so a
 * session let go after this long has nothing unsaved; a pause to think, or a
 * look at another window, is shorter. Focus alone doesn't count: a caret
 * left in the lesson box overnight isn't work.
 */
export const WORKING_IDLE_MS = 10 * 60_000;

/** The session being worked in at `nowMs`, or null. */
export function workingSession(last: Activity | null, nowMs: number): number | null {
  return last && nowMs - last.at < WORKING_IDLE_MS ? last.sessionId : null;
}

/**
 * The past slot after a check: a /today answer (`after`), or the minute's
 * check (`after` null: the slots didn't move). A session being worked in that
 * the answer moved past is carried over. A carried session goes at the first
 * check it isn't worked in any more, so today's checklist comes back by itself
 * once the typing is done (WORKING_IDLE_MS, then the next minute's check), not
 * only when someone clicks "back".
 * One opened from the previous-day link stays until it's closed.
 */
export function nextPast(past: PastSlot | null, before: Slots, after: Slots | null, workingId: number | null): PastSlot | null {
  const carried = after ? carriedOver(before, after, workingId) : null;
  if (carried) return { view: carried, carried: true };
  if (past?.carried && past.view.id !== workingId) return null;
  return past;
}
