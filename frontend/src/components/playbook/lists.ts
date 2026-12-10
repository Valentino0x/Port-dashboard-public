/**
 * Which setups and selected entries the Playbook's lists show. Pure, so
 * tests/playbook-markdown.test.ts can check the rules without a browser.
 */
import type { PlaybookEntrySummary, PlaybookSetup } from './types';
import { SETUP_FIELDS } from './types';

/**
 * A retired setup with nothing in it (no entries, reviewed trades,
 * screenshots or written rules) is left out of every list: the Report Card's
 * five seed names were retired so the Playbook starts empty (owner decision
 * 2026-11-22), and listing them as "retired" would bring them back in all but name.
 */
export function holdsSomething(s: PlaybookSetup): boolean {
  return s.entry_count > 0 || s.trade_count > 0 || s.image_count > 0 || SETUP_FIELDS.some((f) => !!s[f.key]?.trim());
}

/** The Setups view's retired list: retired setups that still hold something. */
export function retiredWorthListing(all: PlaybookSetup[]): PlaybookSetup[] {
  return all.filter((s) => s.active !== 1 && holdsSomething(s));
}

/**
 * The grid's Setup filter: active setups, retired ones that still have
 * entries to find, and whatever the filter is set to now.
 */
export function setupFilterOptions(all: PlaybookSetup[], current?: string): PlaybookSetup[] {
  return all.filter((s) => s.active === 1 || s.entry_count > 0 || String(s.id) === current);
}

/**
 * The grid's selection after a refetch. A filtered list leaves it alone, so
 * a setup can gather entries found under different filters; only the
 * unfiltered list (every entry) shows that a selected one is gone (deleted
 * in another window). Returns the same Set when nothing changes.
 */
export function pruneSelection(selected: Set<string>, list: PlaybookEntrySummary[], filtered: boolean): Set<string> {
  if (filtered || !selected.size) return selected;
  const present = new Set(list.map((e) => e.uid));
  const kept = [...selected].filter((uid) => present.has(uid));
  return kept.length === selected.size ? selected : new Set(kept);
}
