/**
 * The checklist's HTTP API (src/server/checklist.ts, contract §4.9): one
 * function per route. A refused request throws the Playbook's ApiError, so a
 * 409's `uid` / `item_keys` reach the caller. Nothing here touches orders.
 */
import type { Settings } from '../../../types';
import { ApiError } from '../../playbook/api';
import { answerInit } from './wire';
import type { BiasHistoryResponse, WeekReview } from './reviewTypes';
import type {
  AiOutcome, ChecklistKind, ChecklistStatus, ItemView, SessionSummary, SessionView, SipPatch, SipRow,
  TemplateItemInput, TemplateView, TodayResponse,
} from './types';

export { ApiError };

async function errorOf(res: Response): Promise<ApiError> {
  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = await res.json();
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
  } catch { /* not JSON */ }
  const detail = typeof body.error === 'string' ? body.error : '';
  return new ApiError(detail || `HTTP ${res.status}`, res.status, body);
}

/** The body and the status (201 created vs 200 already there). */
async function reqStatus<T>(path: string, init?: RequestInit): Promise<{ body: T; status: number }> {
  // fetch() starts here, before the first await: a save sent from pagehide has to leave before the handler returns.
  const res = await fetch(path, init).catch((e: unknown) => {
    // Over the browser's keepalive allowance (64 KB in flight, every request together): an ordinary request.
    if (init?.keepalive) return fetch(path, { ...init, keepalive: false });
    throw e;
  });
  if (!res.ok) throw await errorOf(res);
  return { body: (await res.json()) as T, status: res.status };
}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  return (await reqStatus<T>(path, init)).body;
}

const send = (method: string, body?: unknown): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body ?? {}),
});

/** The trader's answers: keepalive, so a save sent as the window closes or reloads still lands (wire.ts). */
const save = answerInit;

function query(params: Record<string, string | number | undefined | null>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') q.set(k, String(v));
  const s = q.toString();
  return s ? `?${s}` : '';
}

const BASE = '/api/checklist';
const session = (id: number) => `${BASE}/sessions/${id}`;
const sip = (id: number, uid: string) => `${session(id)}/sip/${encodeURIComponent(uid)}`;

// ── Today and status ──

/** compact: sections [] and only active Stocks in Play rows (the Today's plan card). */
export const getToday = (compact = false) => req<TodayResponse>(`${BASE}/today${compact ? '?compact=1' : ''}`);
export const getStatus = () => req<ChecklistStatus>(`${BASE}/status`);

// ── Sessions ──

export const listSessions = (q: { kind?: ChecklistKind; from?: string; to?: string; limit?: number } = {}) =>
  req<SessionSummary[]>(`${BASE}/sessions${query(q)}`);
/** 201 with a new session (its first read running), 200 when it already existed. */
export const createSession = (kind: ChecklistKind, session_date: string) =>
  req<SessionView>(`${BASE}/sessions`, send('POST', { kind, session_date }));
export const getSession = (id: number) => req<SessionView>(session(id));

// ── History (Phase 5: computed on read, nothing stored) ──

export const getBiasHistory = (q: { from?: string; to?: string } = {}) => req<BiasHistoryResponse>(`${BASE}/bias-history${query(q)}`);
export const getWeekReview = (monday: string) => req<WeekReview>(`${BASE}/weeks/${encodeURIComponent(monday)}/review`);

/** Session-level fields; the review fields stay editable after the lock. */
export interface SessionPatch {
  user_bias?: SessionView['user_bias'];
  user_conviction?: number | null;
  game_plan?: string | null;
  review_bias_correct?: SessionView['review']['bias_correct'];
  review_ai_correct?: SessionView['review']['ai_correct'];
  review_lesson?: string | null;
}
export const updateSession = (id: number, patch: SessionPatch) => req<SessionView>(session(id), save('PUT', patch));

export const updateItem = (id: number, itemKey: string, body: { user_value?: string | null; note?: string | null; checked?: boolean }) =>
  req<ItemView>(`${session(id)}/items/${encodeURIComponent(itemKey)}`, save('PUT', body));

/** 202 at once, `refreshing` set; a 409 when locked or past. */
export const refreshSession = (id: number) => req<SessionView>(`${session(id)}/refresh`, send('POST'));
export const lockSession = (id: number) => req<SessionView>(`${session(id)}/lock`, send('POST'));
export const unlockSession = (id: number) => req<SessionView>(`${session(id)}/unlock`, send('POST', { confirm: true }));
/** Can take up to about 60 s. */
export const runAiBias = (id: number) => req<{ session: SessionView; outcome: AiOutcome }>(`${session(id)}/ai`, send('POST'));

// ── Stocks in Play ──

/** The session's active rows in the new order; answers them, in order. */
export const reorderSip = (id: number, uids: string[]) => req<SipRow[]>(`${session(id)}/sip/order`, save('PUT', { uids }));
/** created false: a suggested or dismissed row turned active. A 409 carries the active row's `uid`. */
export async function addSip(id: number, body: SipPatch & { ticker: string }): Promise<{ row: SipRow; created: boolean }> {
  const r = await reqStatus<SipRow>(`${session(id)}/sip`, save('POST', body));
  return { row: r.body, created: r.status === 201 };
}
export const updateSip = (id: number, uid: string, patch: SipPatch) => req<SipRow>(sip(id, uid), save('PUT', patch));
export const acceptSip = (id: number, uid: string) => req<SipRow>(`${sip(id, uid)}/accept`, save('POST'));
export const dismissSip = (id: number, uid: string) => req<SipRow>(`${sip(id, uid)}/dismiss`, save('POST'));
/** A hand-added row is deleted; a suggested one is dismissed instead (`dismissed: true`). */
export const removeSip = (id: number, uid: string) => req<{ ok: true; dismissed: boolean }>(sip(id, uid), { method: 'DELETE', keepalive: true });

// ── Templates ──

export const getTemplate = (kind: ChecklistKind) => req<TemplateView>(`${BASE}/templates/${kind}`);
/** A 409 carries `item_keys`: items with answers that can't be removed or repurposed. */
export const saveTemplate = (kind: ChecklistKind, items: TemplateItemInput[]) =>
  req<TemplateView>(`${BASE}/templates/${kind}`, send('PUT', { items }));

// ── Settings (the shared PUT /api/settings) ──

/** A refusal is 400 `{ error: 'Invalid settings', detail: 'Error: givebackPct must be …' }`: the message is `detail` without 'Error: '. */
export async function saveSettings(patch: Partial<Settings>): Promise<Settings> {
  const res = await fetch('/api/settings', send('PUT', patch));
  if (res.ok) return (await res.json()) as Settings;
  const err = await errorOf(res);
  const detail = typeof err.body.detail === 'string' ? err.body.detail.replace(/^Error:\s*/, '') : '';
  throw detail ? new ApiError(detail, err.status, err.body) : err;
}

export const getSettings = () => req<Settings>('/api/settings');

/** An error as one line for the UI. */
export const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
