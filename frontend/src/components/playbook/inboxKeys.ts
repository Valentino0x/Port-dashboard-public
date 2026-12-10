/**
 * The Review Inbox's keyboard: one key → one action. Pure (no React, no DOM),
 * so tests/playbook-ui.test.ts can check that nothing fires while typing.
 */
import type { Grade } from './types';

export type InboxAction =
  | { kind: 'next' }
  | { kind: 'prev' }
  | { kind: 'grade'; grade: Grade }
  | { kind: 'promote' }
  | { kind: 'stop' }
  | { kind: 'dismiss' }
  | { kind: 'open' }
  | { kind: 'blur' };

/** What the handler reads off a KeyboardEvent (a plain object in tests). */
export interface KeyLike {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  /** The OS auto-repeat of a held key. */
  repeat: boolean;
  target: unknown;
}

/** A text box, a select or an editable region: its keys are the person typing (JACK TopBar's guard). */
export function isTypingTarget(target: unknown): boolean {
  if (!target || typeof target !== 'object') return false;
  const t = target as { tagName?: unknown; isContentEditable?: unknown };
  const tag = typeof t.tagName === 'string' ? t.tagName.toUpperCase() : '';
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || t.isContentEditable === true;
}

/**
 * Put on the card header that selects a card: Enter there opens the selected
 * trade, where on any other button it presses the button.
 */
export const INBOX_OPEN_ATTR = 'data-inbox-open';

const INTERACTIVE_TAGS = new Set(['BUTTON', 'A', 'SUMMARY']);
const INTERACTIVE_ROLES = new Set([
  'button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio',
  'option', 'combobox', 'slider', 'spinbutton', 'treeitem',
]);

/** An element's attribute, from a DOM element or a plain object's `attrs` (tests). */
function attrOf(target: object, name: string): string | null {
  const t = target as { getAttribute?: unknown; attrs?: Record<string, string> };
  if (typeof t.getAttribute === 'function') return (t.getAttribute as (n: string) => string | null).call(target, name);
  return t.attrs?.[name] ?? null;
}

/** A button, link or other control whose own Enter does something: the browser's to handle. */
export function isInteractiveTarget(target: unknown): boolean {
  if (!target || typeof target !== 'object') return false;
  const tag = typeof (target as { tagName?: unknown }).tagName === 'string' ? (target as { tagName: string }).tagName.toUpperCase() : '';
  if (INTERACTIVE_TAGS.has(tag)) return true;
  const role = attrOf(target, 'role');
  return role != null && INTERACTIVE_ROLES.has(role.trim().toLowerCase());
}

/** The card header marked with INBOX_OPEN_ATTR. */
export function opensOnEnter(target: unknown): boolean {
  return !!target && typeof target === 'object' && attrOf(target, INBOX_OPEN_ATTR) != null;
}

const KEYS: Record<string, InboxAction> = {
  j: { kind: 'next' },
  k: { kind: 'prev' },
  '1': { kind: 'grade', grade: 'A' },
  '2': { kind: 'grade', grade: 'B' },
  '3': { kind: 'grade', grade: 'C' },
  p: { kind: 'promote' },
  s: { kind: 'stop' },
  d: { kind: 'dismiss' },
  Enter: { kind: 'open' },
};

/**
 * Null = not the inbox's key. Never fires with ctrl/meta/alt held (Ctrl+S,
 * Ctrl+V and the browser's own shortcuts), and only Esc does while typing:
 * it leaves the field.
 *
 * Enter on a focused button, link or other control is left to it (the button
 * activates), except on the card header that selects a card (INBOX_OPEN_ATTR):
 * Chromium leaves focus on a clicked header, and a re-click there would
 * re-select an old card after j / k, so Enter opens the selected trade
 * instead. The grade buttons and the chart's 1m / 5m / daily / weekly
 * buttons let go of focus on a mouse click (Choice releaseFocus,
 * TradeChart), so Enter after clicking one opens the trade rather than
 * clearing the grade or picking the view again. Enter anywhere else (the
 * page itself) opens the selected trade.
 *
 * A held key repeats only j / k: every other key writes a review (or leaves
 * the inbox), and a repeat would do it to each card that comes up next.
 */
export function inboxKeyAction(e: KeyLike): InboxAction | null {
  if (e.ctrlKey || e.metaKey || e.altKey) return null;
  if (e.key === 'Escape') return isTypingTarget(e.target) && !e.repeat ? { kind: 'blur' } : null;
  if (isTypingTarget(e.target)) return null;
  if (e.key === 'Enter' && isInteractiveTarget(e.target) && !opensOnEnter(e.target)) return null;
  const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  const a = Object.hasOwn(KEYS, k) ? KEYS[k] : null;
  if (a && e.repeat && a.kind !== 'next' && a.kind !== 'prev') return null;
  return a;
}
