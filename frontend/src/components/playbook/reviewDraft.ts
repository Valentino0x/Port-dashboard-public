/**
 * The review form's unsaved state, kept out of React so
 * tests/playbook-ui.test.ts can check it. Every field (the typed numbers and
 * note, and the grade, setup and tags that save on change) is saved, waiting
 * to be sent (dirty), or sent and not yet answered (open). A save that fails
 * puts its fields back to dirty, unless a later save already carries them, so
 * the next Save sends them again (EntryForm's useDraft does the same); a value
 * that isn't a number is refused and stays dirty. Server values go only into
 * fields that are neither dirty nor open, so an answer never undoes a newer
 * choice and a failed one never shows as saved.
 */
import type { Grade } from './types';
import type { TradeSummary } from './tradeTypes';
import type { ReviewPatch } from './api';
import { parseNumberField } from './tradeText';

export type ReviewTextField = 'planned_stop' | 'planned_target' | 'planned_risk_usd' | 'note';
export type ReviewField = ReviewTextField | 'grade' | 'setup_id' | 'tag_ids';

export interface ReviewValues {
  planned_stop: string;
  planned_target: string;
  planned_risk_usd: string;
  note: string;
  grade: Grade | '';
  /** '' = no setup. */
  setup_id: string;
  tag_ids: number[];
}

/** The form's order, which is also the order fields are named in. */
export const REVIEW_FIELDS: readonly ReviewField[] = ['grade', 'setup_id', 'planned_stop', 'planned_target', 'planned_risk_usd', 'tag_ids', 'note'];

export function reviewValuesOf(t: Pick<TradeSummary, 'review'>): ReviewValues {
  const r = t.review;
  const n = (v: number | null | undefined) => (v != null ? String(v) : '');
  return {
    planned_stop: n(r?.planned_stop),
    planned_target: n(r?.planned_target),
    planned_risk_usd: n(r?.planned_risk_usd),
    note: r?.note ?? '',
    grade: r?.grade ?? '',
    setup_id: r?.setup_id != null ? String(r.setup_id) : '',
    tag_ids: r?.tags.map((x) => x.id) ?? [],
  };
}

const same = (a: ReviewValues[ReviewField], b: ReviewValues[ReviewField]): boolean =>
  Array.isArray(a) && Array.isArray(b) ? a.length === b.length && a.every((x, i) => x === b[i]) : a === b;

/** A typed value that can't be sent: not a number, or a typed risk $ of 0 or less. */
export interface Refusal { field: ReviewField; raw: string; why: 'not_number' | 'not_positive' }

export interface ReviewSend { id: number; fields: ReviewField[]; patch: ReviewPatch }

export class ReviewDraft {
  private v: ReviewValues;
  private readonly dirty = new Set<ReviewField>();
  /** Sends not yet answered, per field. */
  private readonly open = new Map<ReviewField, number>();
  /** The latest send carrying each field. */
  private readonly last = new Map<ReviewField, number>();
  private readonly sends = new Map<number, ReviewField[]>();
  private seq = 0;

  constructor(values: ReviewValues) {
    this.v = values;
  }

  get values(): ReviewValues {
    return this.v;
  }

  change<K extends ReviewField>(k: K, value: ReviewValues[K]): void {
    this.v = { ...this.v, [k]: value };
    this.dirty.add(k);
  }

  /** Server values, into every field that is neither waiting to be sent nor sent and unanswered. */
  adopt(server: ReviewValues): void {
    let next: ReviewValues | null = null;
    for (const k of REVIEW_FIELDS) {
      if (this.dirty.has(k) || this.open.has(k) || same(this.v[k], server[k])) continue;
      next ??= { ...this.v };
      (next as Record<ReviewField, unknown>)[k] = server[k];
    }
    if (next) this.v = next;
  }

  /**
   * One save's worth of the dirty fields named (all when none are): the patch
   * of those holding a value that can go (no longer dirty; open until
   * answered), and the refused ones, which stay dirty. `send` is null when
   * nothing can go.
   */
  take(only?: readonly ReviewField[]): { send: ReviewSend | null; refused: Refusal[] } {
    const fields = (only ?? REVIEW_FIELDS).filter((k) => this.dirty.has(k));
    const patch: ReviewPatch = {};
    const sent: ReviewField[] = [];
    const refused: Refusal[] = [];
    for (const k of fields) {
      if (k === 'note') patch.note = this.v.note.trim() ? this.v.note : null;
      else if (k === 'grade') patch.grade = this.v.grade || null;
      else if (k === 'setup_id') patch.setup_id = this.v.setup_id ? Number(this.v.setup_id) : null;
      else if (k === 'tag_ids') patch.tag_ids = [...this.v.tag_ids];
      else {
        const raw = this.v[k];
        const n = parseNumberField(raw);
        if (n === undefined) { refused.push({ field: k, raw, why: 'not_number' }); continue; }
        if (k === 'planned_risk_usd' && n != null && n <= 0) { refused.push({ field: k, raw, why: 'not_positive' }); continue; }
        patch[k] = n;
      }
      sent.push(k);
    }
    if (!sent.length) return { send: null, refused };
    const id = ++this.seq;
    for (const k of sent) {
      this.dirty.delete(k);
      this.open.set(k, (this.open.get(k) ?? 0) + 1);
      this.last.set(k, id);
    }
    this.sends.set(id, sent);
    return { send: { id, fields: sent, patch }, refused };
  }

  /**
   * A save answered. On failure its fields are dirty again, except those a
   * later save already carries (that one decides); returns the fields put back.
   */
  answered(id: number, ok: boolean): ReviewField[] {
    const fields = this.sends.get(id);
    if (!fields) return [];
    this.sends.delete(id);
    const back: ReviewField[] = [];
    for (const k of fields) {
      const n = (this.open.get(k) ?? 1) - 1;
      if (n > 0) this.open.set(k, n); else this.open.delete(k);
      if (!ok && this.last.get(k) === id) { this.dirty.add(k); back.push(k); }
    }
    return back;
  }

  /** Fields not known to be saved: waiting to be sent, or sent and unanswered. */
  unsaved(): ReviewField[] {
    return REVIEW_FIELDS.filter((k) => this.dirty.has(k) || this.open.has(k));
  }
}

/** Why a field isn't saved: a refused value (its message), or a save that failed (the error). */
export type ReviewProblem = { kind: 'refused'; text: string } | { kind: 'failed'; error: string };

/**
 * The form's error line: each refused value's message, then the failed
 * fields grouped by error, saying that Save sends them again.
 */
export function problemText(problems: Partial<Record<ReviewField, ReviewProblem>>, label: Record<ReviewField, string>): string | null {
  const parts: string[] = [];
  const failed = new Map<string, string[]>();
  for (const k of REVIEW_FIELDS) {
    const p = problems[k];
    if (!p) continue;
    if (p.kind === 'refused') parts.push(p.text);
    else failed.set(p.error, [...(failed.get(p.error) ?? []), label[k]]);
  }
  for (const [error, labels] of failed) {
    parts.push(`${labels.join(', ')} not saved: ${error} (Save sends ${labels.length === 1 ? 'it' : 'them'} again)`);
  }
  return parts.length ? parts.join(' · ') : null;
}

export function refusalText(r: Refusal, label: Record<ReviewField, string>): string {
  return r.why === 'not_positive' ? `${label[r.field]} must be more than 0` : `${label[r.field]}: "${r.raw}" is not a number`;
}

/**
 * The inbox's reason for not doing what was asked while the selected card has
 * unsaved review fields (`action` null: moving off the card).
 */
export function unsavedText(display: string, labels: readonly string[], action: string | null): string {
  const one = labels.length === 1;
  const head = action ? `${display} not ${action}` : `Still on ${display}`;
  return `${head}: its ${labels.join(', ')} ${one ? 'is' : 'are'} not saved. Fix or clear ${one ? 'it' : 'them'}, or press Save, then try again.`;
}
