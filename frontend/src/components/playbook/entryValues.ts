/**
 * The entry form's values, kept out of React so tests/playbook-ui.test.ts can
 * check the "nothing written yet" rule. New entry creates the entry on the
 * server first, and since Phase 3 the server may write the first draft of a
 * section as it does (Big Picture from that morning's checklist, amendment
 * C2). So a new entry is untouched, and Back still discards it, while every
 * field holds what it was created with or nothing: a pre-filled section the
 * trader hasn't edited isn't their writing.
 */
import type { Direction, EntrySection, EntryTimeframe, Grade, PlaybookEntry } from './types';
import { ENTRY_SECTIONS } from './types';

export type EntryValues = {
  title: string;
  setup_id: string;
  timeframe: EntryTimeframe | '';
  session_date: string;
  grade: Grade | '';
  manual_symbol: string;
  manual_direction: Direction | '';
  manual_opened_on: string;
  manual_closed_on: string;
  manual_net_pnl: string;
  manual_r: string;
} & Record<EntrySection, string>;

export const DEFAULT_TITLE = 'Untitled entry';

export function entryValuesOf(e: PlaybookEntry): EntryValues {
  const f = {
    title: e.title ?? '',
    setup_id: e.setup_id != null ? String(e.setup_id) : '',
    timeframe: e.timeframe ?? '',
    session_date: e.session_date ?? '',
    grade: e.grade ?? '',
    manual_symbol: e.manual_symbol ?? '',
    manual_direction: e.manual_direction ?? '',
    manual_opened_on: e.manual_opened_on ?? '',
    manual_closed_on: e.manual_closed_on ?? '',
    manual_net_pnl: e.manual_net_pnl != null ? String(e.manual_net_pnl) : '',
    manual_r: e.manual_r != null ? String(e.manual_r) : '',
  } as EntryValues;
  for (const s of ENTRY_SECTIONS) f[s.key] = e[s.key] ?? '';
  return f;
}

/**
 * Nothing written since the entry was created (`created`: its values as the
 * server created it): each field is blank or as it was created, the title
 * may also be the default, and the session date doesn't count (New entry
 * sets it to today).
 */
export function untouchedSince(f: EntryValues, created: EntryValues): boolean {
  return (Object.keys(f) as (keyof EntryValues)[]).every((k) => {
    if (k === 'session_date') return true;
    const v = f[k].trim();
    if (!v || v === (created[k] ?? '').trim()) return true;
    return k === 'title' && v === DEFAULT_TITLE;
  });
}
