/**
 * The template editor's local copy and what happens to it when the server
 * refuses a save. Pure (no React, no DOM), so tests/checklist-ui.test.ts
 * checks it. A refused save (409, `item_keys`) means items got answers the
 * editor didn't know about: a delete of one, or a change of its type, input
 * or choices, can't stand. The editor re-reads the template and lays the
 * trader's edits over it (`afterRefusal`): the refused items come back as
 * the server has them, offering "disable instead", and every other edit stays.
 */
import { REGIME_ITEM_KEY, SECTIONS, type ChecklistSection, type InputKind, type ItemType, type TemplateItem, type TemplateItemInput, type TemplateView } from './types';

export interface EditItem {
  /** Local identity: the item key, or 'new-<n>' until saved. */
  id: string;
  item_key?: string;
  section: ChecklistSection;
  label: string;
  help: string;
  item_type: ItemType;
  source_key: string | null;
  input_kind: InputKind;
  /** Choices that must stay (an answered item's); [] otherwise. */
  fixedOptions: string[];
  /** Choices as typed, comma-separated (an answered item's additions only). */
  optionsText: string;
  enabled: boolean;
  used: boolean;
  origin: 'seed' | 'user' | 'new';
}

export const splitOptions = (s: string) => [...new Set(s.split(',').map((x) => x.trim()).filter(Boolean))];

export function toEditItem(i: TemplateItem): EditItem {
  // An answered item's choices only grow; the regime item's never change.
  const fixed = i.used || i.item_key === REGIME_ITEM_KEY;
  return {
    id: i.item_key,
    item_key: i.item_key,
    section: i.section,
    label: i.label,
    help: i.help ?? '',
    item_type: i.item_type,
    source_key: i.source_key,
    input_kind: i.input_kind,
    fixedOptions: fixed ? (i.options ?? []) : [],
    optionsText: fixed ? '' : (i.options ?? []).join(', '),
    enabled: i.enabled,
    used: i.used,
    origin: i.origin,
  };
}

export const toEdit = (view: TemplateView): EditItem[] => view.items.map(toEditItem);

/** The PUT body: every item, A to H, in the order shown. */
export function toInput(items: EditItem[]): TemplateItemInput[] {
  return SECTIONS.flatMap((sec) => items.filter((i) => i.section === sec)).map((i) => {
    const choice = i.input_kind === 'choice';
    const options = choice ? [...new Set([...i.fixedOptions, ...splitOptions(i.optionsText)])] : null;
    return {
      ...(i.item_key ? { item_key: i.item_key } : {}),
      section: i.section,
      label: i.label.trim(),
      help: i.help.trim() || null,
      item_type: i.item_type,
      source_key: i.item_type === 'manual' ? null : i.source_key,
      input_kind: i.item_type === 'auto' ? 'none' : i.input_kind,
      options,
      enabled: i.enabled,
    };
  });
}

/** What's wrong before sending, in words; null when it can go. */
export function problemOf(items: EditItem[]): string | null {
  for (const i of items) {
    const name = i.label.trim() || '(an item without a label)';
    if (!i.label.trim()) return 'Every item needs a label.';
    if (i.item_type !== 'manual' && !i.source_key) return `${name}: pick the reading it shows.`;
    if (i.input_kind === 'choice' && i.item_type !== 'auto') {
      const n = new Set([...i.fixedOptions, ...splitOptions(i.optionsText)]).size;
      if (n < 2 || n > 12) return `${name}: a choice needs 2 to 12 options.`;
    }
  }
  return null;
}

/**
 * The refused items by name. A deleted item is gone from the edited list, so
 * the names come from the template as last loaded or saved, then from the
 * edits (an item renamed in this round), and the key only as a last resort.
 */
export function refusedNames(keys: string[], saved: TemplateView | null, edited: EditItem[]): string[] {
  return keys.map((k) => saved?.items.find((i) => i.item_key === k)?.label ?? edited.find((i) => i.item_key === k)?.label ?? k);
}

/** The template as last known, with the refused items marked as having answers: the stand-in when it can't be re-read. */
export function markUsed(view: TemplateView, keys: string[]): TemplateView {
  const set = new Set(keys);
  return { ...view, items: view.items.map((i) => (set.has(i.item_key) && !i.used ? { ...i, used: true } : i)) };
}

const choicesOf = (i: EditItem): string[] => [...new Set([...i.fixedOptions, ...splitOptions(i.optionsText)])];

/** An edited item over the server's copy of it: a now-answered item's type, input and source are the server's, its old choices kept. */
function overServer(e: EditItem, f: TemplateItem, refused: boolean): EditItem {
  const fixed = f.used || f.item_key === REGIME_ITEM_KEY;
  const wasFixed = e.used || e.item_key === REGIME_ITEM_KEY;
  if (!fixed) {
    if (!wasFixed) return { ...e, used: false };
    return { ...e, used: false, fixedOptions: [], optionsText: choicesOf(e).join(', ') };
  }
  if (wasFixed && !refused) return { ...e, used: f.used };
  const kept = f.options ?? [];
  const extra = e.input_kind === 'choice' ? choicesOf(e).filter((o) => !kept.includes(o)) : [];
  return {
    ...e,
    used: f.used,
    item_type: f.item_type,
    source_key: f.source_key,
    input_kind: f.input_kind,
    fixedOptions: f.input_kind === 'choice' ? kept : [],
    optionsText: f.input_kind === 'choice' ? extra.join(', ') : '',
  };
}

/**
 * After a refused save: the trader's edits over the template re-read from the
 * server (`fresh`; `base` is the copy the edits started from).
 * - An edited item keeps its label, help, section, order and enabled; one the
 *   server now counts as answered takes back its saved type, input and source
 *   (choices only grow, so any new ones typed stay).
 * - A refused item the trader deleted comes back as the server has it.
 * - An item added on the server since `base` (another window) is added, so
 *   saving doesn't delete it; one gone from the server is dropped.
 * - Every other delete stays.
 * Items put back go after the item before them on the server, in the same
 * section, else first in their section.
 */
export function afterRefusal(edited: EditItem[], base: TemplateView, fresh: TemplateView, refused: string[]): EditItem[] {
  const freshBy = new Map(fresh.items.map((i) => [i.item_key, i]));
  const baseKeys = new Set(base.items.map((i) => i.item_key));
  const refusedSet = new Set(refused);
  const out: EditItem[] = [];
  for (const e of edited) {
    if (!e.item_key) { out.push(e); continue; }
    const f = freshBy.get(e.item_key);
    if (f) out.push(overServer(e, f, refusedSet.has(e.item_key)));
  }
  const present = new Set(out.map((i) => i.item_key).filter((k): k is string => !!k));
  fresh.items.forEach((f, idx) => {
    if (present.has(f.item_key)) return;
    if (!refusedSet.has(f.item_key) && baseKeys.has(f.item_key)) return;
    const back = toEditItem(f);
    let at = -1;
    for (let j = idx - 1; j >= 0 && at < 0; j--) {
      const prev = fresh.items[j];
      if (prev.section !== f.section) break;
      at = out.findIndex((i) => i.item_key === prev.item_key);
      if (at >= 0 && out[at].section !== f.section) at = -1;
    }
    if (at >= 0) out.splice(at + 1, 0, back);
    else {
      const first = out.findIndex((i) => i.section === f.section);
      if (first >= 0) out.splice(first, 0, back);
      else out.push(back);
    }
    present.add(f.item_key);
  });
  return out;
}
