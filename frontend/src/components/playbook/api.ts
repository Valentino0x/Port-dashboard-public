import type {
  EntryFilters, EntryPatch, Grade, PlaybookEntry, PlaybookEntrySummary, PlaybookImage, PlaybookSetup,
  PlaybookTag, Section, SetupDetail, SetupPatch,
} from './types';
import type { InboxResponse, Trade, TradeChartPayload, TradeList, TradeQuery, UnpairedClose } from './tradeTypes';
import type { CandidateList, NightlyRunsResponse, NightlyStatus, RunJob, TradeMarksResponse } from './runTypes';
import type { AssistResponse, SetupStatsDetail, SimilarEntry, StatsOverview } from './statsTypes';
import type { BreakdownScope, BreakdownsResponse, RankBasis, RankWindow, RankingResponse } from './analyticsTypes';

/**
 * A refused request. `body` is the parsed JSON body ({} when not JSON), so a
 * 409's extra fields (`entry_uid`, `conflict`, `trade_key`, `keys`) reach the
 * caller; the message is the backend's `{ error }`, else the status.
 */
export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly body: Record<string, unknown>) {
    super(message);
  }
}

async function errorOf(res: Response): Promise<ApiError> {
  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = await res.json();
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
  } catch { /* not JSON */ }
  const detail = typeof body.error === 'string' ? body.error : '';
  return new ApiError(detail || `HTTP ${res.status}`, res.status, body);
}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, init);
  if (!res.ok) throw await errorOf(res);
  return res.json() as Promise<T>;
}

const send = (method: string, body?: unknown, extra?: RequestInit): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body ?? {}),
  ...extra,
});

function query(params: Record<string, string | number | undefined | null>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') q.set(k, String(v));
  const s = q.toString();
  return s ? `?${s}` : '';
}

/** Keys hold '|', spaces and '/' (futures): always one encoded path segment. */
const trade = (key: string) => `/api/playbook/trades/${encodeURIComponent(key)}`;

// ── Setups ──

export const listSetups = (all = false) => req<PlaybookSetup[]>(`/api/playbook/setups${all ? '?all=1' : ''}`);
export const getSetup = (id: number) => req<SetupDetail>(`/api/playbook/setups/${id}`);
export const createSetup = (body: SetupPatch & { name: string; entry_uids?: string[] }) =>
  req<PlaybookSetup>('/api/playbook/setups', send('POST', body));
export const updateSetup = (id: number, patch: SetupPatch, extra?: RequestInit) =>
  req<PlaybookSetup>(`/api/playbook/setups/${id}`, send('PUT', patch, extra));
export const retireSetup = (id: number) => req<{ ok: true }>(`/api/playbook/setups/${id}`, { method: 'DELETE' });

// ── Entries ──

export const listEntries = (f: EntryFilters) =>
  req<PlaybookEntrySummary[]>(`/api/playbook/entries${query({ ...f })}`);
export const getEntry = (uid: string) => req<PlaybookEntry>(`/api/playbook/entries/${encodeURIComponent(uid)}`);
export const createEntry = (body: EntryPatch) => req<PlaybookEntry>('/api/playbook/entries', send('POST', body));
export const updateEntry = (uid: string, patch: EntryPatch, extra?: RequestInit) =>
  req<PlaybookEntry>(`/api/playbook/entries/${encodeURIComponent(uid)}`, send('PUT', patch, extra));
export const deleteEntry = (uid: string) =>
  req<{ ok: true }>(`/api/playbook/entries/${encodeURIComponent(uid)}`, { method: 'DELETE' });
export const setEntryTags = (uid: string, tagIds: number[]) =>
  req<PlaybookTag[]>(`/api/playbook/entries/${encodeURIComponent(uid)}/tags`, send('PUT', { tag_ids: tagIds }));
/** Link an entry to a trade (null unlinks). A 409 `conflict` asks which grade/setup to keep: send `prefer`. */
export const linkEntryTrade = (uid: string, trade_key: string | null, prefer?: 'entry' | 'review') =>
  req<PlaybookEntry>(`/api/playbook/entries/${encodeURIComponent(uid)}/trade`, send('PUT', prefer ? { trade_key, prefer } : { trade_key }));

// ── Trades and reviews ──

export const listTrades = (q: TradeQuery = {}) => {
  const { linked, ...rest } = q;
  return req<TradeList>(`/api/playbook/trades${query({ ...rest, linked: linked == null ? undefined : linked ? 1 : 0 })}`);
};
/** A non-anchor leg key resolves to its trade. */
export const getTrade = (key: string) => req<Trade>(trade(key));
export const listUnpaired = () => req<UnpairedClose[]>('/api/playbook/trades/unpaired');
export const getInbox = () => req<InboxResponse>('/api/playbook/inbox');

/** Only the keys present change. 'promoted' is the server's to set. */
export interface ReviewPatch {
  status?: 'inbox' | 'reviewed' | 'dismissed';
  grade?: Grade | null;
  setup_id?: number | null;
  planned_stop?: number | null;
  planned_target?: number | null;
  planned_risk_usd?: number | null;
  note?: string | null;
  tag_ids?: number[];
}
export const putReview = (key: string, patch: ReviewPatch) => req<Trade>(`${trade(key)}/review`, send('PUT', patch));
export const deleteReview = (key: string) => req<{ ok: true }>(`${trade(key)}/review`, { method: 'DELETE' });
/** 201 with the new entry; a 409 carries the `entry_uid` already linking it. */
export const promoteTrade = (key: string, title?: string) =>
  req<PlaybookEntry>(`${trade(key)}/promote`, send('POST', title ? { title } : {}));
export const dismissTrades = (body: { keys: string[] } | { closed_before: string }) =>
  req<{ dismissed: number }>('/api/playbook/trades/dismiss', send('POST', body));
/** Attach an orphaned review to a trade. */
export const rekeyReview = (key: string, trade_key: string) =>
  req<Trade>(`/api/playbook/reviews/${encodeURIComponent(key)}/rekey`, send('POST', { trade_key }));

export const mergeLegs = (keys: string[]) => req<Trade>('/api/playbook/legs/merge', send('POST', { keys }));
export const splitLeg = (leg_key: string) => req<{ trades: Trade[] }>('/api/playbook/legs/split', send('POST', { leg_key }));
/** A trade key dissolves the trade's manual merges ("Restore automatic grouping"). */
export const resetLeg = (leg_key: string) => req<{ trade: Trade }>('/api/playbook/legs/reset', send('POST', { leg_key }));

/** cachedOnly answers from local bars only and never calls TradeStation (the cards' mini charts). */
export const getTradeChart = (key: string, cachedOnly: boolean, signal?: AbortSignal) =>
  req<TradeChartPayload>(`${trade(key)}/chart${cachedOnly ? '?cached=1' : ''}`, signal ? { signal } : undefined);

// ── Phase 4: the nightly job, setup stats, the AI assist ──

export const getRuns = (q: { job?: RunJob; from?: string; to?: string; limit?: number } = {}) =>
  req<NightlyRunsResponse>(`/api/playbook/runs${query({ ...q })}`);
export const getNightlyStatus = () => req<NightlyStatus>('/api/playbook/nightly/status');
/** 202 at once: the run goes on in the background (poll getRuns, or wait for the WS message). A 409 carries the running `run_uid`. */
export const runNightly = (body: { job?: RunJob; session?: string }) =>
  req<{ run_uid: string; job: RunJob; run_date: string }>('/api/playbook/nightly/run', send('POST', body));
/** One open-trade mark per post-close session, oldest first (an unknown key answers `marks: []`). */
export const getTradeMarks = (key: string) => req<TradeMarksResponse>(`${trade(key)}/marks`);
/** 404 when no evening run stored a list for that session. */
export const getCandidates = (forDate: string) => req<CandidateList>(`/api/playbook/candidates${query({ for: forDate })}`);

export const getStats = () => req<StatsOverview>('/api/playbook/stats');
export const getSetupStats = (id: number) => req<SetupStatsDetail>(`/api/playbook/stats/${id}`);

// ── The whole Playbook (Phase 5): context, not a test ──

/** A bad range is a 400 whose message names the field ('from: after to'). */
export const getBreakdowns = (q: { scope?: BreakdownScope; from?: string; to?: string } = {}) =>
  req<BreakdownsResponse>(`/api/playbook/analytics/breakdowns${query({ ...q })}`);
export const getRanking = (q: { window?: RankWindow; basis?: RankBasis } = {}) =>
  req<RankingResponse>(`/api/playbook/analytics/ranking${query({ ...q })}`);

/** Free (no AI): past entries like this one. */
export const getSimilar = (uid: string, limit?: number) =>
  req<SimilarEntry[]>(`/api/playbook/entries/${encodeURIComponent(uid)}/similar${query({ limit })}`);
/** A paid call (about 60 s at worst). Nothing is stored on the entry: the trader inserts the draft. 409 when no trade is linked. */
export const assistEntry = (uid: string) =>
  req<AssistResponse>(`/api/playbook/entries/${encodeURIComponent(uid)}/assist`, send('POST', {}));

/** A JACK named screen (src/jack/types.ts ScreenDef, the fields read here). */
export interface JackScreen { name: string; description: string; enabled: boolean }
export const listJackScreens = () => req<JackScreen[]>('/api/jack/screens');

/** The Review Inbox's first close date (setting playbookInboxFrom). Settings answer `{ error, detail }` on a bad value. */
export async function setInboxFrom(date: string): Promise<void> {
  const res = await fetch('/api/settings', send('PUT', { playbookInboxFrom: date }));
  if (res.ok) return;
  const err = await errorOf(res);
  const detail = typeof err.body.detail === 'string' ? err.body.detail.replace(/^Error:\s*/, '') : '';
  throw detail ? new ApiError(detail, err.status, err.body) : err;
}

// ── Images ──

export type ImageOwner = { entry: string } | { setup: number };

/**
 * Raw-body upload through XHR rather than fetch: fetch can't report upload
 * progress, and an 8 MB screenshot over a slow link is worth a progress bar.
 */
export function uploadImage(
  owner: ImageOwner,
  section: Section,
  blob: Blob,
  meta: { width: number; height: number; caption?: string },
  onProgress?: (fraction: number) => void,
): Promise<PlaybookImage> {
  const url = `/api/playbook/images${query({
    ...('entry' in owner ? { entry: owner.entry } : { setup: owner.setup }),
    section,
    caption: meta.caption,
    w: meta.width,
    h: meta.height,
  })}`;
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url);
    xhr.setRequestHeader('Content-Type', blob.type);
    xhr.responseType = 'text';
    xhr.upload.onprogress = (e) => { if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total); };
    xhr.onload = () => {
      let body: unknown = null;
      try { body = JSON.parse(xhr.responseText); } catch { /* not JSON */ }
      if (xhr.status >= 200 && xhr.status < 300 && body) resolve(body as PlaybookImage);
      else reject(new Error((body as { error?: string } | null)?.error || `HTTP ${xhr.status}`));
    };
    xhr.onerror = () => reject(new Error('network error'));
    xhr.onabort = () => reject(new Error('upload aborted'));
    xhr.send(blob);
  });
}

export const updateImage = (id: number, patch: { caption?: string | null; section?: Section }) =>
  req<PlaybookImage>(`/api/playbook/images/${id}`, send('PUT', patch));
export const deleteImage = (id: number) => req<{ ok: true }>(`/api/playbook/images/${id}`, { method: 'DELETE' });
export async function reorderImages(ids: number[]): Promise<void> {
  // The response body isn't needed (and may be empty); only the status is.
  const res = await fetch('/api/playbook/images/order', send('PUT', { ids }));
  if (!res.ok) throw await errorOf(res);
}
