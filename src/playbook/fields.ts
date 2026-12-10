/**
 * Input cleaning shared by the Playbook's writers (setups.ts, entries.ts,
 * images.ts). Each throws a PlaybookError(400) naming the field, so the router
 * answers a bad value with `{ error }` before anything is written.
 */
import { PlaybookError } from './types';

/** Markdown fields are notes, not documents: generous, but bounded. */
export const MAX_MARKDOWN = 200_000;
const MAX_LINE = 500;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

const bad = (field: string, why: string) => new PlaybookError(400, `${field}: ${why}`);

/** A JSON body as a plain object (an absent body reads as empty). */
export function bodyObject(body: unknown): Record<string, unknown> {
  if (body === undefined || body === null) return {};
  if (typeof body !== 'object' || Array.isArray(body)) throw new PlaybookError(400, 'expected a JSON object');
  return body as Record<string, unknown>;
}

/** Markdown text kept as typed; empty or blank is stored as NULL. */
export function cleanMarkdown(field: string, v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'string') throw bad(field, 'must be text');
  if (v.length > MAX_MARKDOWN) throw bad(field, `longer than ${MAX_MARKDOWN.toLocaleString('en-US')} characters`);
  return v.trim() === '' ? null : v;
}

/** One line of text (a title, a caption, a symbol), trimmed; empty is NULL. */
export function cleanLine(field: string, v: unknown, max = MAX_LINE): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'string') throw bad(field, 'must be text');
  const s = v.trim().replace(/\s+/g, ' ');
  if (s.length > max) throw bad(field, `longer than ${max} characters`);
  return s === '' ? null : s;
}

/** One of `allowed`, or NULL for null / ''. */
export function cleanEnum<T extends string>(field: string, v: unknown, allowed: readonly T[]): T | null {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v !== 'string' || !(allowed as readonly string[]).includes(v)) {
    throw bad(field, `must be one of ${allowed.join(', ')}`);
  }
  return v as T;
}

/** A real calendar day (Date.parse rolls 02-30 over to March, so the day must survive the round trip). */
const isDay = (ymd: string) => {
  const t = Date.parse(`${ymd}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === ymd;
};

/** YYYY-MM-DD, or NULL. */
export function cleanDate(field: string, v: unknown): string | null {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v !== 'string' || !DATE.test(v) || !isDay(v)) throw bad(field, 'must be YYYY-MM-DD');
  return v;
}

/** A date, or a date and time (a manual trade's opened / closed), or NULL. */
export function cleanDateTime(field: string, v: unknown): string | null {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v !== 'string' || !DATE_TIME.test(v.trim()) || !isDay(v.trim().slice(0, 10))) throw bad(field, 'must be YYYY-MM-DD or YYYY-MM-DDTHH:MM');
  return v.trim();
}

/** A finite number (a numeric string is read as one), or NULL. */
export function cleanNumber(field: string, v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  if (!Number.isFinite(n)) throw bad(field, 'must be a number');
  return n;
}

/** A positive integer id (a route param or a body field). */
export function cleanId(field: string, v: unknown): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : NaN;
  if (!Number.isSafeInteger(n) || n <= 0) throw bad(field, 'must be a positive integer id');
  return n;
}
