/**
 * The checklist's keyboard: one key → one action. Pure (no React, no DOM),
 * so tests/checklist-ui.test.ts can check that nothing fires while typing or
 * with a modifier held.
 *
 *   Tab / Shift+Tab   the browser's own focus through the item rows
 *   Enter             on a focused item row: mark / unmark it, then the next row
 *   1 / 2 / 3         bias risk on / neutral / risk off (BIASES order)
 *   Shift+1…5         conviction (by e.code Digit1–5: Shift+1 is '!' as a key)
 *   Esc               leave the field or row
 */
import { BIASES, type Bias, type ChecklistSection } from './types';

export type ChecklistAction =
  | { kind: 'toggle'; itemKey: string }
  | { kind: 'bias'; bias: Bias }
  | { kind: 'conviction'; value: number }
  | { kind: 'blur' };

/** What the handler reads off a KeyboardEvent (a plain object in tests). */
export interface KeyLike {
  key: string;
  code: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  /** The OS auto-repeat of a held key. */
  repeat: boolean;
  target: unknown;
}

/** On every item row: its item key and section, so Enter knows what to mark and whether a lock allows it. */
export const ROW_ATTR = 'data-checklist-item';
export const ROW_SECTION_ATTR = 'data-checklist-section';

/** A text box, a select or an editable region: its keys are the person typing (JACK TopBar's guard). */
export function isTypingTarget(target: unknown): boolean {
  if (!target || typeof target !== 'object') return false;
  const t = target as { tagName?: unknown; isContentEditable?: unknown };
  const tag = typeof t.tagName === 'string' ? t.tagName.toUpperCase() : '';
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || t.isContentEditable === true;
}

/** An element's attribute, from a DOM element or a plain object's `attrs` (tests). */
function attrOf(target: unknown, name: string): string | null {
  if (!target || typeof target !== 'object') return null;
  const t = target as { getAttribute?: unknown; attrs?: Record<string, string> };
  if (typeof t.getAttribute === 'function') return (t.getAttribute as (n: string) => string | null).call(target, name);
  return t.attrs?.[name] ?? null;
}

/**
 * Null = not the checklist's key. Never fires with ctrl, meta or alt held
 * (Ctrl+S, Ctrl+V, Alt for the desktop app's menu bar), on a held key's
 * repeat, or while typing in a field; Esc alone also works while typing (it
 * leaves the field). Enter acts only on an item row itself, so Enter on a
 * button inside a row presses the button. While the session isn't editable
 * (locked or past) only Esc and Enter on a post-close (H) row do anything.
 */
export function checklistKeyAction(e: KeyLike, ctx: { editable: boolean }): ChecklistAction | null {
  if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return null;
  if (e.key === 'Escape') return { kind: 'blur' };
  if (isTypingTarget(e.target)) return null;
  if (e.key === 'Enter') {
    if (e.shiftKey) return null;
    const itemKey = attrOf(e.target, ROW_ATTR);
    if (!itemKey) return null;
    const section = attrOf(e.target, ROW_SECTION_ATTR) as ChecklistSection | null;
    if (!ctx.editable && section !== 'H') return null;
    return { kind: 'toggle', itemKey };
  }
  if (!ctx.editable) return null;
  if (e.shiftKey) {
    const m = /^Digit([1-5])$/.exec(e.code);
    return m ? { kind: 'conviction', value: Number(m[1]) } : null;
  }
  const i = ['1', '2', '3'].indexOf(e.key);
  return i >= 0 ? { kind: 'bias', bias: BIASES[i] } : null;
}
