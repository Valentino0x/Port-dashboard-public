/**
 * Finding an account's recent tweet IDs without logging in, and fetching one
 * tweet. Paths are tried in the spec's order and the first that yields an ID
 * wins; each attempt is recorded so the health column can say which worked.
 *
 *   syndication      https://syndication.twitter.com/srv/timeline-profile/screen-name/{handle}
 *                    HTML whose __NEXT_DATA__ JSON lists ~100 recent tweets. Works for
 *                    public accounts (verified 2026-10-25); a protected account's
 *                    timeline comes back as an empty entries array, not an error.
 *   syndication-cdn  https://cdn.syndication.twimg.com/timeline/profile?screen_name={handle}
 *                    Answered 200 with an empty body on 2026-10-25 — kept as the spec's fallback.
 *   fxtwitter        GET {FXTWITTER_BASE_URL}/{handle}: user metadata (id, name, protected)
 *                    and, should it ever include them, recent status IDs.
 *   xapi             X API v2, only with X_BEARER_TOKEN. An app-only token reads public
 *                    accounts; a protected account needs a user-context token from a
 *                    following account (a later phase adds that login).
 *
 * Protected accounts are not readable by any of these: the poller flips them
 * to access = 'browser' for the desktop app's X reader (see normalize.ts).
 */
import { BROWSER_UA, getJson, getText, HttpError } from './http';
import { parseXTimeline, XTimeline } from './normalize';

export type DiscoveryPath = 'syndication' | 'syndication-cdn' | 'fxtwitter' | 'xapi';

export interface Discovery {
  /** Newest first, de-duplicated. */
  ids: string[];
  path: DiscoveryPath;
  /** Full X API objects when that path answered — the content fallback when fxtwitter can't serve a tweet. */
  xTimeline: XTimeline | null;
}

export interface DiscoveryAttempt {
  path: DiscoveryPath;
  ids: number;
  error: string | null;
}

export class DiscoveryError extends Error {
  constructor(message: string, readonly attempts: DiscoveryAttempt[], readonly isProtected: boolean) {
    super(message);
    this.name = 'DiscoveryError';
  }
}

/** Thrown by lookupFxUser when fxtwitter says the account doesn't exist (or is suspended). */
export class UserNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UserNotFoundError';
  }
}

export interface FxUser {
  /** X's numeric user id, as a string. */
  id: string | null;
  name: string | null;
  screenName: string | null;
  protected: boolean;
}

/** The HTTP functions discovery uses, injectable for tests. */
export interface DiscoveryHttp {
  getText: typeof getText;
  getJson: typeof getJson;
}
export const defaultHttp: DiscoveryHttp = { getText, getJson };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const ID = /^\d{1,25}$/;
const idOf = (v: unknown): string | null => (typeof v === 'string' && ID.test(v) ? v : null);

// ── Pure parsers ───────────────────────────────────────────────────────────

/**
 * Tweet IDs from the syndication profile page: `props.pageProps.timeline.entries[]`,
 * each `content.tweet.id_str` (or `entry_id: 'tweet-<id>'`). Throws when the
 * page has no __NEXT_DATA__ or no entries array — a format change, not "no tweets".
 */
export function idsFromSyndicationHtml(html: string): string[] {
  const m = /<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/.exec(html);
  if (!m) throw new Error('syndication page has no __NEXT_DATA__ (blocked, or the format changed)');
  let data: unknown;
  try { data = JSON.parse(m[1]); } catch { throw new Error('syndication __NEXT_DATA__ is not JSON'); }
  const props = isObj(data) && isObj(data.props) && isObj(data.props.pageProps) ? data.props.pageProps : null;
  const timeline = props && isObj(props.timeline) ? props.timeline : null;
  if (!timeline || !Array.isArray(timeline.entries)) throw new Error('syndication page has no timeline entries (format changed?)');
  const out: string[] = [];
  const seen = new Set<string>();
  for (const e of timeline.entries) {
    if (!isObj(e)) continue;
    if (typeof e.type === 'string' && e.type !== 'tweet') continue;
    const tweet = isObj(e.content) && isObj(e.content.tweet) ? e.content.tweet : null;
    let id = tweet ? idOf(tweet.id_str) : null;
    if (!id && typeof e.entry_id === 'string') id = /^tweet-(\d+)$/.exec(e.entry_id)?.[1] ?? null;
    if (id && !seen.has(id)) { seen.add(id); out.push(id); }
  }
  return out;
}

/**
 * Tweet IDs anywhere in a JSON value: every object that has a text field
 * (`text` / `full_text`) and an id (`id_str`, or a digit-string `id`), in
 * document order. User objects have no text, so their ids are not picked up.
 */
export function tweetIdsIn(node: unknown, depth = 0): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const walk = (n: unknown, d: number): void => {
    if (d > 12 || n === null || typeof n !== 'object') return;
    if (Array.isArray(n)) { for (const x of n) walk(x, d + 1); return; }
    const o = n as Record<string, unknown>;
    const hasText = typeof o.text === 'string' || typeof o.full_text === 'string';
    const id = idOf(o.id_str) ?? idOf(o.id);
    if (hasText && id && !seen.has(id)) { seen.add(id); out.push(id); }
    for (const v of Object.values(o)) walk(v, d + 1);
  };
  walk(node, depth);
  return out;
}

/** The CDN syndication body (JSON text or already-parsed); an empty body is simply no IDs. */
export function idsFromSyndicationJson(body: unknown): string[] {
  let data: unknown = body;
  if (typeof body === 'string') {
    if (!body.trim()) return [];
    try { data = JSON.parse(body); } catch { throw new Error('syndication CDN body is not JSON'); }
  }
  return tweetIdsIn(data);
}

/** fxtwitter's user endpoint → the fields we keep; null when the response has no user object. */
export function fxUserFrom(json: unknown): FxUser | null {
  const u = isObj(json) && isObj(json.user) ? json.user : null;
  if (!u) return null;
  return {
    id: typeof u.id === 'string' ? u.id : typeof u.id === 'number' ? String(u.id) : null,
    name: typeof u.name === 'string' ? u.name : null,
    screenName: typeof u.screen_name === 'string' ? u.screen_name : null,
    protected: u.protected === true,
  };
}

// ── Network ────────────────────────────────────────────────────────────────

const SYNDICATION_URL = (handle: string) => `https://syndication.twitter.com/srv/timeline-profile/screen-name/${encodeURIComponent(handle)}`;
const SYNDICATION_CDN_URL = (handle: string) => `https://cdn.syndication.twimg.com/timeline/profile?screen_name=${encodeURIComponent(handle)}`;
const X_API = 'https://api.x.com/2';

/**
 * The syndication endpoint rate-limits per client (x-rate-limit-limit: 30 per
 * window, seen 2026-10-25) and the limit is shared by every handle we poll, so
 * one 429 pauses that path for all of them until the window resets — the
 * other paths still run. Default pause when no reset header comes back: 15 min.
 */
const DEFAULT_RATE_PAUSE_MS = 15 * 60_000;
let syndicationPausedUntil = 0;

/** When the syndication path resumes (ISO), or null when it is not paused. */
export function syndicationPausedUntilIso(): string | null {
  return Date.now() < syndicationPausedUntil ? new Date(syndicationPausedUntil).toISOString() : null;
}

/** Tests: forget any pause. */
export function resetSyndicationPause(): void {
  syndicationPausedUntil = 0;
}

/** Milliseconds to wait, from a 429's headers: x-rate-limit-reset (epoch seconds) or retry-after (seconds). */
export function rateLimitPauseMs(headers: Record<string, string>, now = Date.now()): number {
  const reset = Number(headers['x-rate-limit-reset']);
  if (Number.isFinite(reset) && reset > 0) return Math.max(1_000, reset * 1000 - now + 1_000);
  const retry = Number(headers['retry-after']);
  if (Number.isFinite(retry) && retry > 0) return retry * 1000;
  return DEFAULT_RATE_PAUSE_MS;
}

function noteRateLimit(err: unknown): void {
  if (err instanceof HttpError && err.status === 429) {
    syndicationPausedUntil = Math.max(syndicationPausedUntil, Date.now() + rateLimitPauseMs(err.headers));
  }
}

function assertSyndicationOpen(): void {
  const until = syndicationPausedUntilIso();
  if (until) throw new Error(`rate limited until ${until}`);
}

function fxErrorMessage(err: unknown): string {
  if (err instanceof HttpError && isObj(err.body) && typeof err.body.message === 'string') return err.body.message;
  return err instanceof Error ? err.message : String(err);
}

/**
 * fxtwitter's user lookup. Throws UserNotFoundError on a 404 (with fxtwitter's
 * own reason: "User not found", "User is suspended"), HttpError on anything else.
 */
export async function lookupFxUser(handle: string, fxBase: string, http: DiscoveryHttp = defaultHttp): Promise<FxUser> {
  try {
    const json = await http.getJson(`${fxBase}/${encodeURIComponent(handle)}`);
    const user = fxUserFrom(json);
    if (!user) throw new UserNotFoundError(`fxtwitter returned no user for @${handle}`);
    return user;
  } catch (err) {
    if (err instanceof HttpError && err.status === 404) throw new UserNotFoundError(`@${handle}: ${fxErrorMessage(err)}`);
    throw err;
  }
}

/** One tweet via fxtwitter; null when it answers 404 (deleted, protected, or never existed). */
export async function fetchFxTweet(handle: string, id: string, fxBase: string, http: DiscoveryHttp = defaultHttp): Promise<unknown | null> {
  try {
    return await http.getJson(`${fxBase}/${encodeURIComponent(handle)}/status/${id}`);
  } catch (err) {
    if (err instanceof HttpError && err.status === 404) return null;
    throw err;
  }
}

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

export async function fetchXUserId(handle: string, token: string, http: DiscoveryHttp = defaultHttp): Promise<string> {
  const json = await http.getJson(`${X_API}/users/by/username/${encodeURIComponent(handle)}`, { headers: bearer(token) });
  const id = isObj(json) && isObj(json.data) ? idOf(json.data.id) : null;
  if (!id) throw new Error(`X API returned no user id for @${handle}`);
  return id;
}

export async function fetchXTimeline(userId: string, token: string, sinceId: string | null, http: DiscoveryHttp = defaultHttp): Promise<XTimeline> {
  const params = new URLSearchParams({
    max_results: '20',
    'tweet.fields': 'created_at,referenced_tweets,entities,attachments,author_id,in_reply_to_user_id',
    expansions: 'attachments.media_keys,author_id',
    'media.fields': 'url,preview_image_url,type',
    'user.fields': 'username',
  });
  if (sinceId) params.set('since_id', sinceId);
  const json = await http.getJson(`${X_API}/users/${userId}/tweets?${params}`, { headers: bearer(token) });
  return parseXTimeline(json);
}

export interface DiscoverOptions {
  fxBase: string;
  /** '' = the X API path is skipped. */
  xBearerToken: string;
  /** Newest stored tweet id, for the X API's since_id. */
  sinceId: string | null;
  /** Cached X user id, so the X API path needn't look it up. */
  xUserId: string | null;
  /** Called with the fxtwitter user record when that path ran — the caller caches the id and learns `protected`. */
  onUser?: (user: FxUser) => void;
}

/**
 * Try every path in order; the first with ≥ 1 ID wins. Throws DiscoveryError
 * when none produced an ID, saying why for each, and flagging a protected
 * account so the poller can hand it to the desktop reader.
 */
export async function discoverTweetIds(handle: string, opts: DiscoverOptions, http: DiscoveryHttp = defaultHttp): Promise<Discovery> {
  const attempts: DiscoveryAttempt[] = [];
  let isProtected = false;
  const tryPath = async (path: DiscoveryPath, run: () => Promise<Discovery | null>): Promise<Discovery | null> => {
    try {
      const d = await run();
      attempts.push({ path, ids: d?.ids.length ?? 0, error: null });
      return d && d.ids.length > 0 ? d : null;
    } catch (err) {
      attempts.push({ path, ids: 0, error: fxErrorMessage(err) });
      return null;
    }
  };

  const synd = await tryPath('syndication', async () => {
    assertSyndicationOpen();
    try {
      const html = await http.getText(SYNDICATION_URL(handle), { headers: { 'User-Agent': BROWSER_UA } });
      return { ids: idsFromSyndicationHtml(html), path: 'syndication', xTimeline: null };
    } catch (err) {
      noteRateLimit(err);
      throw err;
    }
  });
  if (synd) return synd;

  const cdn = await tryPath('syndication-cdn', async () => {
    assertSyndicationOpen();
    try {
      const body = await http.getText(SYNDICATION_CDN_URL(handle), { headers: { 'User-Agent': BROWSER_UA } });
      return { ids: idsFromSyndicationJson(body), path: 'syndication-cdn', xTimeline: null };
    } catch (err) {
      noteRateLimit(err);
      throw err;
    }
  });
  if (cdn) return cdn;

  const fx = await tryPath('fxtwitter', async () => {
    const json = await http.getJson(`${opts.fxBase}/${encodeURIComponent(handle)}`);
    const user = fxUserFrom(json);
    if (user) { isProtected = user.protected; opts.onUser?.(user); }
    return { ids: tweetIdsIn(json), path: 'fxtwitter', xTimeline: null };
  });
  if (fx) return fx;

  if (opts.xBearerToken) {
    const x = await tryPath('xapi', async () => {
      const userId = opts.xUserId ?? await fetchXUserId(handle, opts.xBearerToken, http);
      const tl = await fetchXTimeline(userId, opts.xBearerToken, opts.sinceId, http);
      return { ids: tl.ids, path: 'xapi', xTimeline: tl };
    });
    if (x) return x;
  }

  const detail = attempts.map((a) => `${a.path}: ${a.error ?? `${a.ids} ids`}`).join('; ');
  const message = isProtected
    ? `@${handle} is a protected account: the public endpoints can't read it — handed to the desktop app's X reader (log in there as the account that follows it)`
    : `no discovery path returned tweet IDs for @${handle} (${detail})`;
  throw new DiscoveryError(message, attempts, isProtected);
}
