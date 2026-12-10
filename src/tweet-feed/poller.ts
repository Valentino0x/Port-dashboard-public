/**
 * The poller: every TWEET_FEED_POLL_SEC it walks the enabled sources by
 * priority and, per source, discovers → filters → fetches → parses → stores →
 * emits 'tweet:new' → records health. One source's failure never skips the
 * others and nothing here throws out of a tick.
 *
 * Two ways in:
 *   access = 'public'   this file reads the account (src/tweet-feed/discovery.ts).
 *   access = 'browser'  the desktop app's X reader (electron/x-reader.cjs) reads
 *                       it logged in as the owner and POSTs the timeline here
 *                       (ingestBrowserPayload). The server tick leaves those alone.
 *   access = 'xapi'     this file reads it through the X API with the owner's
 *                       OAuth login (xauth.ts) — pay-per-use, no desktop app needed.
 *                       A public source whose account turns out to be protected
 *                       is flipped to 'xapi' when that login exists, else 'browser'.
 *
 * Politeness: tweets are fetched one at a time with a 300 ms gap, at most 25
 * per source per tick; a failing source backs off exponentially (cap 15 min).
 * Tests swap the network out with useTransport().
 */
import { EventEmitter } from 'events';
import { tweetFeedConfig } from './config';
import {
  Discovery, DiscoveryError, discoverTweetIds, fetchFxTweet, fetchXTimeline, fetchXUserId, FxUser, lookupFxUser, UserNotFoundError,
} from './discovery';
import {
  disableSource, existingTweetIds, FlowRow, getSourceByHandle, insertSource, insertTweetWithFlows, listSources,
  newestTweetId, recordHealth, SourceAccess, sourceCounts, SourceRow, TweetRow, updateSource,
} from './db';
import { sleep } from './http';
import { normalizeFxTweet, normalizeXTweet, TweetInput, tweetsFromGraphql } from './normalize';
import { parseTweet, PROFILE_NAMES, PROFILES } from './parser';
import { getXUserToken, xUserConnected, xUserStatus } from './xauth';

export const FETCH_GAP_MS = 300;
export const SOURCE_GAP_MS = 1_000;
export const MAX_FETCH_PER_TICK = 25;
export const MAX_BACKOFF_MS = 15 * 60_000;
const FIRST_TICK_MS = 25_000;
/** How long an id that fxtwitter 404'd, or that was a retweet/reply without flow lines, is left alone before being tried again. */
const UNAVAILABLE_TTL_MS = 6 * 60 * 60_000;

// ── Errors ─────────────────────────────────────────────────────────────────

/** A request-level problem with an HTTP status for the router. */
export class SourceError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'SourceError';
  }
}

// ── Transport (swapped out in tests) ───────────────────────────────────────

export interface DiscoverArgs {
  sinceId: string | null;
  xUserId: string | null;
  onUser?: (user: FxUser) => void;
}

/** A protected account's recent posts through the X API with the owner's login. */
export interface XUserTimeline {
  userId: string;
  /** Newest first, as the API lists them. */
  inputs: TweetInput[];
}

export interface Transport {
  discover(handle: string, args: DiscoverArgs): Promise<Discovery>;
  /** fxtwitter's status JSON, or null when it has no such tweet. */
  fetchTweet(handle: string, id: string): Promise<unknown | null>;
  lookupUser(handle: string): Promise<FxUser>;
  /** access = 'xapi': the account's timeline since `sinceId` with the owner's user token (throws XNotConnectedError when there is none). */
  xTimeline(handle: string, xUserId: string | null, sinceId: string | null): Promise<XUserTimeline>;
  sleep(ms: number): Promise<void>;
}

export const defaultTransport: Transport = {
  discover: (handle, args) => discoverTweetIds(handle, {
    fxBase: tweetFeedConfig.fxtwitterBaseUrl, xBearerToken: tweetFeedConfig.xBearerToken, ...args,
  }),
  fetchTweet: (handle, id) => fetchFxTweet(handle, id, tweetFeedConfig.fxtwitterBaseUrl),
  lookupUser: (handle) => lookupFxUser(handle, tweetFeedConfig.fxtwitterBaseUrl),
  xTimeline: async (handle, xUserId, sinceId) => {
    const token = await getXUserToken();
    const userId = xUserId ?? await fetchXUserId(handle, token);
    const tl = await fetchXTimeline(userId, token, sinceId);
    return { userId, inputs: tl.ids.map((id) => normalizeXTweet(tl.tweets.get(id)!, tl, handle)) };
  },
  sleep,
};

let transport: Transport = defaultTransport;

/** Replace the network layer (tests); null restores the real one. */
export function useTransport(t: Transport | null): void {
  transport = t ?? defaultTransport;
}

// ── Events ─────────────────────────────────────────────────────────────────

export interface TweetNewEvent {
  tweet: TweetRow;
  flows: FlowRow[];
  source: SourceRow;
}

/** 'tweet:new' fires once per inserted tweet, with the source row (Phase 5 consumes this). */
export const tweetFeedEvents = new EventEmitter<{ 'tweet:new': [TweetNewEvent] }>();

function emitNew(e: TweetNewEvent): void {
  try {
    tweetFeedEvents.emit('tweet:new', e);
  } catch (err) {
    console.warn('[tweet-feed] tweet:new listener threw:', String(err));
  }
}

// ── Pure helpers ───────────────────────────────────────────────────────────

/** 0 after a first failure (retry next tick), then doubling from 2× the poll interval, capped at 15 min. */
export function backoffMs(consecutiveFails: number, pollMs: number): number {
  if (consecutiveFails <= 1) return 0;
  return Math.min(pollMs * 2 ** (consecutiveFails - 1), MAX_BACKOFF_MS);
}

/** Whether a source's backoff has elapsed. A few seconds of slack absorbs timer jitter. */
export function isDue(source: Pick<SourceRow, 'consecutive_fails' | 'last_run_at'>, pollMs: number, now = Date.now()): boolean {
  const wait = backoffMs(source.consecutive_fails, pollMs);
  if (wait === 0 || !source.last_run_at) return true;
  const last = Date.parse(source.last_run_at);
  if (Number.isNaN(last)) return true;
  return now - last >= wait - Math.min(5_000, pollMs / 10);
}

export type HealthStatus = 'green' | 'amber' | 'red' | 'disabled';

/** The spec's badge: green < 2× poll interval since the last success, amber < 30 min, else red. */
export function healthStatus(source: Pick<SourceRow, 'enabled' | 'last_success_at'>, pollSec: number, now = Date.now()): HealthStatus {
  if (!source.enabled) return 'disabled';
  if (!source.last_success_at) return 'red';
  const age = now - Date.parse(source.last_success_at);
  if (Number.isNaN(age)) return 'red';
  if (age < 2 * pollSec * 1000) return 'green';
  if (age < 30 * 60_000) return 'amber';
  return 'red';
}

const HANDLE = /^[A-Za-z0-9_]{1,15}$/;

/** An X handle without the @; throws SourceError(400) otherwise. */
export function parseHandle(raw: unknown): string {
  const s = String(raw ?? '').trim().replace(/^@/, '');
  if (!HANDLE.test(s)) throw new SourceError(400, 'handle must be 1–15 letters, digits or underscores');
  return s;
}

// ── Storing one tweet ──────────────────────────────────────────────────────

export type SkipReason = 'retweet' | 'reply' | 'duplicate';

export interface IngestOutcome {
  inserted: boolean;
  skipped: SkipReason | null;
  flows: number;
  event: TweetNewEvent | null;
}

/** Parse with the source's profile, drop retweets/replies without flow lines, store, emit. */
export function ingestOne(source: SourceRow, input: TweetInput): IngestOutcome {
  const parsed = parseTweet(input.text, { profile: source.parser_profile, tweetDate: input.createdAt, mediaCount: input.media.length });
  if (parsed.alerts.length === 0) {
    if (input.isRetweet) return { inserted: false, skipped: 'retweet', flows: 0, event: null };
    if (input.isReply) return { inserted: false, skipped: 'reply', flows: 0, event: null };
  }
  const row = insertTweetWithFlows({
    id: input.id,
    source_id: source.id,
    author: input.author,
    text: input.text,
    created_at: input.createdAt,
    url: input.url,
    kind: parsed.kind,
    media_json: input.media.length ? JSON.stringify(input.media) : null,
    raw_json: JSON.stringify(input.raw),
    source: input.source,
  }, parsed.alerts);
  if (!row.inserted) return { inserted: false, skipped: 'duplicate', flows: 0, event: null };
  const event: TweetNewEvent = { tweet: row.tweet, flows: row.flows, source };
  emitNew(event);
  return { inserted: true, skipped: null, flows: row.flows.length, event };
}

// ── Public-path polling ────────────────────────────────────────────────────

export interface PollResult {
  handle: string;
  access: SourceAccess;
  ok: boolean;
  /** Discovery path that worked. */
  path: string | null;
  discovered: number;
  fetched: number;
  inserted: number;
  skipped: number;
  flows: number;
  error: string | null;
  /** Set when the source was not polled at all. */
  notPolled: 'backoff' | 'browser' | 'busy' | null;
}

const lastLoggedError = new Map<number, string>();
const unavailable = new Map<string, number>();
const inflight = new Set<number>();

function blank(source: SourceRow): PollResult {
  return {
    handle: source.handle, access: source.access, ok: false, path: null, discovered: 0, fetched: 0, inserted: 0,
    skipped: 0, flows: 0, error: null, notPolled: null,
  };
}

/**
 * Poll one public source end to end. Never throws: every failure lands in
 * the result and in the source's health columns. A source already being
 * polled is reported as notPolled: 'busy'.
 */
export async function pollSource(source: SourceRow, opts: { force?: boolean } = {}): Promise<PollResult> {
  const result = blank(source);
  if (source.access === 'browser') {
    result.notPolled = 'browser';
    result.error = `@${source.handle} is read by the desktop app's X reader, not the server`;
    return result;
  }
  if (inflight.has(source.id)) { result.notPolled = 'busy'; return result; }
  inflight.add(source.id);
  const at = new Date().toISOString();
  try {
    if (!PROFILES[source.parser_profile]) {
      throw new SourceError(400, `unknown parser profile "${source.parser_profile}" (have ${PROFILE_NAMES.join(', ')})`);
    }
    if (source.access === 'xapi') {
      // The owner's X login reads the account directly: one request, the posts in it.
      const tl = await transport.xTimeline(source.handle, source.x_user_id, newestTweetId(source.id));
      if (tl.userId && tl.userId !== source.x_user_id) cacheUser(source, { id: tl.userId, name: null, screenName: null, protected: true });
      result.path = 'xapi';
      result.discovered = tl.inputs.length;
      const have = existingTweetIds(tl.inputs.map((t) => t.id));
      for (const input of tl.inputs) {
        if (have.has(input.id)) { result.skipped++; continue; }
        result.fetched++;
        const out = ingestOne(source, input);
        if (out.inserted) { result.inserted++; result.flows += out.flows; } else result.skipped++;
      }
      recordHealth(source.id, { ok: true, at, path: 'xapi', newCount: result.inserted });
      result.ok = true;
      lastLoggedError.delete(source.id);
      if (result.inserted > 0) console.log(`[tweet-feed] @${source.handle}: ${result.inserted} new tweet(s), ${result.flows} flow line(s), via the X API`);
      return result;
    }
    const disc = await transport.discover(source.handle, {
      sinceId: newestTweetId(source.id),
      xUserId: source.x_user_id,
      // Cached as soon as it is seen, so a protected account (whose discovery then fails) still gets its id and name.
      onUser: (u) => cacheUser(source, u),
    });
    result.path = disc.path;
    result.discovered = disc.ids.length;

    const have = existingTweetIds(disc.ids);
    const now = Date.now();
    for (const [id, until] of unavailable) if (until <= now) unavailable.delete(id);
    const fresh = disc.ids.filter((id) => !have.has(id) && !unavailable.has(id)).slice(0, MAX_FETCH_PER_TICK);
    const fetchErrors: string[] = [];
    for (let i = 0; i < fresh.length; i++) {
      if (i > 0) await transport.sleep(FETCH_GAP_MS);
      const id = fresh[i];
      try {
        const raw = await transport.fetchTweet(source.handle, id);
        let input: TweetInput | null = null;
        if (raw !== null) input = normalizeFxTweet(raw, source.handle, id);
        else if (disc.xTimeline?.tweets.has(id)) input = normalizeXTweet(disc.xTimeline.tweets.get(id)!, disc.xTimeline, source.handle);
        if (!input) {
          unavailable.set(id, Date.now() + UNAVAILABLE_TTL_MS);
          result.skipped++;
          continue;
        }
        result.fetched++;
        const out = ingestOne(source, input);
        if (out.inserted) {
          result.inserted++;
          result.flows += out.flows;
        } else {
          result.skipped++;
          // A retweet or reply without flow lines is never stored, so remember it or it would be re-fetched every tick.
          if (out.skipped === 'retweet' || out.skipped === 'reply') unavailable.set(id, Date.now() + UNAVAILABLE_TTL_MS);
        }
      } catch (err) {
        fetchErrors.push(`${id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const error = fetchErrors.length ? `fetch failed for ${fetchErrors.length}/${fresh.length} tweet(s): ${fetchErrors[0]}` : null;
    recordHealth(source.id, { ok: true, at, path: disc.path, newCount: result.inserted, error });
    result.ok = true;
    result.error = error;
    lastLoggedError.delete(source.id);
    if (result.inserted > 0) {
      console.log(`[tweet-feed] @${source.handle}: ${result.inserted} new tweet(s), ${result.flows} flow line(s), via ${disc.path}`);
    }
    if (error) console.warn(`[tweet-feed] @${source.handle}: ${error}`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    result.error = message;
    try {
      if (err instanceof DiscoveryError && err.isProtected) {
        // Hand a protected account to the owner's own login: the X API when it is connected, else the desktop reader.
        const access: SourceAccess = xUserConnected() ? 'xapi' : 'browser';
        updateSource(source.id, { access });
        result.access = access;
      }
      recordHealth(source.id, { ok: false, at, error: message });
    } catch (dbErr) {
      console.error('[tweet-feed] could not record health:', String(dbErr));
    }
    if (lastLoggedError.get(source.id) !== message) {
      console.warn(`[tweet-feed] @${source.handle}: ${message}`);
      lastLoggedError.set(source.id, message);
    }
  } finally {
    inflight.delete(source.id);
  }
  return result;
}

/** Keep what the fxtwitter user record told us: the X user id, and a display name if none was set. */
function cacheUser(source: SourceRow, user: FxUser | null): void {
  if (!user) return;
  const patch: { x_user_id?: string; display_name?: string } = {};
  if (user.id && user.id !== source.x_user_id) patch.x_user_id = user.id;
  if (!source.display_name && user.name) patch.display_name = user.name;
  if (Object.keys(patch).length) {
    try { updateSource(source.id, patch); } catch (err) { console.warn('[tweet-feed] could not cache user record:', String(err)); }
  }
}

let busy = false;
let lastTickAt: string | null = null;
let startedAt: string | null = null;

export function isPolling(): boolean {
  return busy;
}

/**
 * One tick over every enabled public source, by priority. Returns null when a
 * tick is already running (the router answers 409). `force` ignores backoff.
 */
export async function pollAll(opts: { force?: boolean } = {}): Promise<{ at: string; results: PollResult[] } | null> {
  if (busy) return null;
  busy = true;
  const at = new Date().toISOString();
  const results: PollResult[] = [];
  try {
    const pollMs = tweetFeedConfig.pollSec * 1000;
    let polled = 0;
    for (const source of listSources({ enabledOnly: true })) {
      if (source.access === 'browser') continue;
      if (!opts.force && !isDue(source, pollMs)) {
        results.push({ ...blank(source), notPolled: 'backoff', error: source.last_error });
        continue;
      }
      if (polled > 0) await transport.sleep(SOURCE_GAP_MS);
      polled++;
      results.push(await pollSource(source, opts));
    }
  } catch (err) {
    console.error('[tweet-feed] tick failed:', String(err));
  } finally {
    busy = false;
    lastTickAt = at;
  }
  return { at, results };
}

// ── Browser reader (desktop app) ───────────────────────────────────────────

export interface IngestResult {
  handle: string;
  /** Tweets found in the payload. */
  received: number;
  inserted: number;
  skipped: number;
  flows: number;
  error: string | null;
}

/**
 * Store a timeline the desktop reader captured for a handle. Null when the
 * handle isn't a source. A payload with no tweets in it counts as a failure
 * for the source's health — X changed its format, or the reader isn't logged in.
 */
export function ingestBrowserPayload(handle: string, payload: unknown): IngestResult | null {
  const source = getSourceByHandle(handle);
  if (!source) return null;
  const at = new Date().toISOString();
  const result: IngestResult = { handle: source.handle, received: 0, inserted: 0, skipped: 0, flows: 0, error: null };
  try {
    if (!PROFILES[source.parser_profile]) throw new Error(`unknown parser profile "${source.parser_profile}"`);
    const inputs = tweetsFromGraphql(payload, source.handle);
    result.received = inputs.length;
    if (inputs.length === 0) throw new Error('the captured timeline had no tweets in it (X changed its format, or the reader is not logged in)');
    const have = existingTweetIds(inputs.map((t) => t.id));
    for (const input of inputs) {
      if (have.has(input.id)) { result.skipped++; continue; }
      const out = ingestOne(source, input);
      if (out.inserted) { result.inserted++; result.flows += out.flows; } else result.skipped++;
    }
    recordHealth(source.id, { ok: true, at, path: 'browser', newCount: result.inserted });
    lastLoggedError.delete(source.id);
    if (result.inserted > 0) console.log(`[tweet-feed] @${source.handle}: ${result.inserted} new tweet(s), ${result.flows} flow line(s), via the desktop X reader`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    result.error = message;
    try { recordHealth(source.id, { ok: false, at, error: message }); } catch (dbErr) { console.error('[tweet-feed] could not record health:', String(dbErr)); }
    if (lastLoggedError.get(source.id) !== message) {
      console.warn(`[tweet-feed] @${source.handle} (desktop reader): ${message}`);
      lastLoggedError.set(source.id, message);
    }
  }
  return result;
}

/** The desktop reader could not read a handle (not logged in, X error): mark the source's health. */
export function recordBrowserFailure(handle: string, error: string): boolean {
  const source = getSourceByHandle(handle);
  if (!source) return false;
  recordHealth(source.id, { ok: false, at: new Date().toISOString(), error });
  if (lastLoggedError.get(source.id) !== error) {
    console.warn(`[tweet-feed] @${source.handle} (desktop reader): ${error}`);
    lastLoggedError.set(source.id, error);
  }
  return true;
}

export interface ReaderStatus {
  /** null until the reader has reported. */
  loggedIn: boolean | null;
  lastSeenAt: string | null;
  lastError: string | null;
  machine: string | null;
}

let reader: ReaderStatus = { loggedIn: null, lastSeenAt: null, lastError: null, machine: null };
let loginRequested = false;
let readNowRequested = false;

export function setReaderStatus(s: Partial<Omit<ReaderStatus, 'lastSeenAt'>>): ReaderStatus {
  reader = { ...reader, ...s, lastSeenAt: new Date().toISOString() };
  return reader;
}

/** The reader asked for its targets: it is alive. */
export function touchReader(): void {
  reader = { ...reader, lastSeenAt: new Date().toISOString() };
}

/** Ask the desktop reader to open the X login window on its next check-in. */
export function requestReaderLogin(): void {
  loginRequested = true;
}

/** Ask the desktop reader to read every browser source on its next check-in. */
export function requestReaderRead(): void {
  readNowRequested = true;
}

export interface ReaderTargets {
  pollSec: number;
  /** Enabled sources with access = 'browser'. */
  handles: string[];
  loginRequested: boolean;
  readNow: boolean;
}

/** What the desktop reader should do; the one-shot flags are cleared by reading them. */
export function readerTargets(): ReaderTargets {
  touchReader();
  const handles = listSources({ enabledOnly: true }).filter((s) => s.access === 'browser').map((s) => s.handle);
  const out = { pollSec: tweetFeedConfig.pollSec, handles, loginRequested, readNow: readNowRequested };
  loginRequested = false;
  readNowRequested = false;
  return out;
}

// ── Source management ──────────────────────────────────────────────────────

export type SourceWithHealth = SourceRow & { tweets: number; flows: number; status: HealthStatus };

export function sourceHealth(now = Date.now()): SourceWithHealth[] {
  const counts = sourceCounts();
  return listSources().map((s) => ({
    ...s,
    tweets: counts.get(s.id)?.tweets ?? 0,
    flows: counts.get(s.id)?.flows ?? 0,
    status: healthStatus(s, tweetFeedConfig.pollSec, now),
  }));
}

export interface NewSourceFields {
  handle: unknown;
  display_name?: unknown;
  parser_profile?: unknown;
  poll_priority?: unknown;
  access?: unknown;
}

function parseProfile(raw: unknown): string {
  const p = String(raw ?? 'generic').trim();
  if (!PROFILES[p]) throw new SourceError(400, `unknown parser profile "${p}" (have ${PROFILE_NAMES.join(', ')})`);
  return p;
}

function parsePriority(raw: unknown): number {
  if (raw === undefined || raw === null || raw === '') return 0;
  const n = Number(raw);
  if (!Number.isInteger(n)) throw new SourceError(400, 'poll_priority must be a whole number');
  return n;
}

export const ACCESS_MODES: SourceAccess[] = ['public', 'browser', 'xapi'];

function parseAccess(raw: unknown): SourceAccess | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (raw === 'public' || raw === 'browser' || raw === 'xapi') return raw;
  throw new SourceError(400, "access must be 'public', 'browser' or 'xapi'");
}

/**
 * Add an account: validate, confirm it exists on X via fxtwitter (404 with
 * fxtwitter's reason if not), insert, and run its first poll so the panel
 * isn't empty. A protected account is stored with access = 'browser' and left
 * for the desktop reader, which is asked to read it right away.
 */
export async function addSource(fields: NewSourceFields): Promise<{ source: SourceRow; initial: PollResult | null }> {
  const handle = parseHandle(fields.handle);
  const parser_profile = parseProfile(fields.parser_profile);
  const poll_priority = parsePriority(fields.poll_priority);
  const requestedAccess = parseAccess(fields.access);
  if (getSourceByHandle(handle)) throw new SourceError(409, `@${handle} is already a source`);

  let user: FxUser;
  try {
    user = await transport.lookupUser(handle);
  } catch (err) {
    if (err instanceof UserNotFoundError) throw new SourceError(404, err.message);
    throw new SourceError(502, `could not look up @${handle}: ${err instanceof Error ? err.message : String(err)}`);
  }

  const access: SourceAccess = requestedAccess ?? (user.protected ? (xUserConnected() ? 'xapi' : 'browser') : 'public');
  if (access === 'xapi' && !xUserConnected()) throw new SourceError(400, 'access = xapi needs the X API connected first (Sources → X API)');
  const display = typeof fields.display_name === 'string' && fields.display_name.trim() ? fields.display_name.trim() : user.name;
  const source = insertSource({
    handle: user.screenName ?? handle, display_name: display, parser_profile, poll_priority, x_user_id: user.id, access,
  });
  if (access === 'browser') {
    recordHealth(source.id, { ok: false, at: new Date().toISOString(), error: 'protected account — waiting for the desktop app\'s X reader (connect your X login there)' });
    requestReaderRead();
    return { source: getSourceByHandle(source.handle)!, initial: null };
  }
  const initial = await pollSource(source, { force: true });
  return { source: getSourceByHandle(source.handle)!, initial };
}

/** Validate a PUT body into a patch; unknown fields are ignored. */
export function parseSourcePatch(body: unknown): Parameters<typeof updateSource>[1] {
  const b = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  const patch: Parameters<typeof updateSource>[1] = {};
  if (b.display_name !== undefined) {
    if (b.display_name !== null && typeof b.display_name !== 'string') throw new SourceError(400, 'display_name must be text or null');
    patch.display_name = b.display_name === null ? null : b.display_name.trim() || null;
  }
  if (b.parser_profile !== undefined) patch.parser_profile = parseProfile(b.parser_profile);
  if (b.enabled !== undefined) {
    if (![true, false, 0, 1, '0', '1'].includes(b.enabled as never)) throw new SourceError(400, 'enabled must be true/false');
    patch.enabled = b.enabled === true || b.enabled === 1 || b.enabled === '1' ? 1 : 0;
  }
  if (b.poll_priority !== undefined) patch.poll_priority = parsePriority(b.poll_priority);
  if (b.access !== undefined) {
    const a = parseAccess(b.access);
    if (a === undefined) throw new SourceError(400, "access must be 'public', 'browser' or 'xapi'");
    if (a === 'xapi' && !xUserConnected()) throw new SourceError(400, 'access = xapi needs the X API connected first (Sources → X API)');
    patch.access = a;
  }
  if (Object.keys(patch).length === 0) throw new SourceError(400, 'nothing to update (display_name, parser_profile, enabled, poll_priority, access)');
  return patch;
}

export { disableSource };

// ── Lifecycle ──────────────────────────────────────────────────────────────

let timer: NodeJS.Timeout | null = null;
let firstTick: NodeJS.Timeout | null = null;

export function startTweetFeed(): void {
  if (!tweetFeedConfig.enabled) {
    console.log('[tweet-feed] disabled (TWEET_FEED_ENABLED)');
    return;
  }
  startedAt = new Date().toISOString();
  const tick = () => {
    pollAll().catch((err) => console.error('[tweet-feed] tick failed:', String(err)));
  };
  timer = setInterval(tick, tweetFeedConfig.pollSec * 1000);
  firstTick = setTimeout(tick, FIRST_TICK_MS);
  let n = 0;
  try { n = listSources({ enabledOnly: true }).length; } catch { /* status line only */ }
  console.log(`[tweet-feed] poller started (${n} source(s), every ${tweetFeedConfig.pollSec}s; syndication → fxtwitter → X API, protected accounts via the desktop X reader)`);
}

export function stopTweetFeed(): void {
  if (timer) clearInterval(timer);
  if (firstTick) clearTimeout(firstTick);
  timer = null;
  firstTick = null;
}

export function tweetFeedStatus() {
  return {
    enabled: tweetFeedConfig.enabled,
    pollSec: tweetFeedConfig.pollSec,
    running: busy,
    startedAt,
    lastTickAt,
    reader,
    xapi: xUserStatus(),
    sources: sourceHealth(),
  };
}
