/**
 * The X API as a second reader for protected accounts: OAuth 2.0 user
 * context (PKCE), logged in as the owner, whose own follows make protected
 * timelines readable through `GET /2/users/:id/tweets`. The desktop X reader
 * (electron/x-reader.cjs) does the same job for free through the browser
 * session; this path costs per post read on X's pay-per-use API but runs on
 * the server with no desktop app open — a source chooses with access = 'xapi'.
 *
 * Needs an X developer app: X_CLIENT_ID (and X_CLIENT_SECRET for a
 * confidential client) in .env, with X_REDIRECT_URI registered on the app
 * exactly (default http://localhost:8080/tweet-feed/x/callback). Scopes:
 * tweet.read users.read offline.access (the refresh token), plus tweet.write
 * and media.write for the Daily Five's approved threads (src/daily-five/post.ts);
 * a token granted before those were asked for can read but not post, so the
 * granted scopes are remembered and a reconnect is offered. Tokens live in
 * the auth_tokens table under broker 'x' beside the broker tokens; X rotates
 * the refresh token on every refresh, so the new pair is always saved.
 * Tests swap the HTTP calls out with useXHttp().
 */
import axios from 'axios';
import { createHash, randomBytes } from 'crypto';
import { getDb } from '../db/schema';
import { deleteToken, ensureTokenTable, loadToken, saveToken } from '../db/tokens';
import { tweetFeedConfig } from './config';

export const X_AUTH_URL = 'https://x.com/i/oauth2/authorize';
export const X_TOKEN_URL = 'https://api.x.com/2/oauth2/token';
export const X_REVOKE_URL = 'https://api.x.com/2/oauth2/revoke';
export const X_ME_URL = 'https://api.x.com/2/users/me';
export const X_SCOPES = ['tweet.read', 'users.read', 'offline.access', 'tweet.write', 'media.write'];
/** What posting a thread with images needs. */
export const X_POST_SCOPES = ['tweet.write', 'media.write'];
export const TOKEN_BROKER = 'x';
const LOGIN_TTL_MS = 10 * 60_000;
/** Refresh when this close to expiry. */
const REFRESH_SLACK_MS = 60_000;
const META_USER = 'x_user';
const META_SCOPES = 'x_scopes';

export class XNotConnectedError extends Error {
  constructor(message = 'the X API is not connected — connect it under Sources') {
    super(message);
    this.name = 'XNotConnectedError';
  }
}

// ── PKCE (pure) ────────────────────────────────────────────────────────────

const b64url = (buf: Buffer) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** 43-character high-entropy verifier (RFC 7636). */
export function pkceVerifier(): string {
  return b64url(randomBytes(32));
}

/** S256 challenge for a verifier. */
export function pkceChallenge(verifier: string): string {
  return b64url(createHash('sha256').update(verifier, 'ascii').digest());
}

// ── HTTP (swapped out in tests) ────────────────────────────────────────────

export interface XHttp {
  /** POST a form body; resolves the JSON reply, throws Error(message) on a non-2xx with X's description. */
  postForm(url: string, form: Record<string, string>, headers: Record<string, string>): Promise<unknown>;
  getJson(url: string, headers: Record<string, string>): Promise<unknown>;
}

function xErrorText(err: unknown): string {
  if (axios.isAxiosError(err)) {
    const d = err.response?.data as Record<string, unknown> | undefined;
    const desc = d && (typeof d.error_description === 'string' ? d.error_description : typeof d.detail === 'string' ? d.detail : typeof d.error === 'string' ? d.error : null);
    return `${err.response?.status ? `HTTP ${err.response.status}` : err.message}${desc ? `: ${desc}` : ''}`;
  }
  return err instanceof Error ? err.message : String(err);
}

const defaultXHttp: XHttp = {
  async postForm(url, form, headers) {
    try {
      const r = await axios.post(url, new URLSearchParams(form).toString(), { headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers }, timeout: 15_000 });
      return r.data;
    } catch (err) {
      throw new Error(xErrorText(err));
    }
  },
  async getJson(url, headers) {
    try {
      const r = await axios.get(url, { headers, timeout: 15_000 });
      return r.data;
    } catch (err) {
      throw new Error(xErrorText(err));
    }
  },
};
let http: XHttp = defaultXHttp;

/** Tests: replace the HTTP layer (null restores the real one). */
export function useXHttp(h: XHttp | null): void {
  http = h ?? defaultXHttp;
}

// ── Config ─────────────────────────────────────────────────────────────────

export function xAuthConfigured(): boolean {
  return tweetFeedConfig.xClientId !== '';
}

function clientAuthHeaders(): Record<string, string> {
  if (!tweetFeedConfig.xClientSecret) return {};
  return { Authorization: `Basic ${Buffer.from(`${tweetFeedConfig.xClientId}:${tweetFeedConfig.xClientSecret}`).toString('base64')}` };
}

// ── Login ──────────────────────────────────────────────────────────────────

const pendingLogins = new Map<string, { verifier: string; at: number }>();

/** The authorize URL to send the owner to; the verifier waits for the callback (10 min). */
export function beginLogin(now = Date.now()): { url: string; state: string } {
  if (!xAuthConfigured()) throw new Error('X_CLIENT_ID is not set (see .env.example)');
  for (const [k, v] of pendingLogins) if (now - v.at > LOGIN_TTL_MS) pendingLogins.delete(k);
  const state = b64url(randomBytes(24));
  const verifier = pkceVerifier();
  pendingLogins.set(state, { verifier, at: now });
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: tweetFeedConfig.xClientId,
    redirect_uri: tweetFeedConfig.xRedirectUri,
    scope: X_SCOPES.join(' '),
    state,
    code_challenge: pkceChallenge(verifier),
    code_challenge_method: 'S256',
  });
  return { url: `${X_AUTH_URL}?${params}`, state };
}

interface TokenReply {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  token_type?: string;
}

function parseTokenReply(json: unknown): TokenReply {
  const o = (typeof json === 'object' && json !== null ? json : {}) as Record<string, unknown>;
  if (typeof o.access_token !== 'string' || !o.access_token) throw new Error('X returned no access token');
  return {
    access_token: o.access_token,
    refresh_token: typeof o.refresh_token === 'string' ? o.refresh_token : undefined,
    expires_in: typeof o.expires_in === 'number' ? o.expires_in : undefined,
    scope: typeof o.scope === 'string' ? o.scope : undefined,
  };
}

function storeTokens(t: TokenReply, previousRefresh: string | null, now = Date.now()): void {
  ensureTokenTable();
  const expiresAt = now + (t.expires_in ?? 7200) * 1000;
  saveToken(TOKEN_BROKER, t.access_token, t.refresh_token ?? previousRefresh ?? '', expiresAt);
  if (t.scope) metaSet(META_SCOPES, t.scope);
}

export interface XUser {
  id: string;
  username: string;
  name: string | null;
}

function metaGet(key: string): string | null {
  return (getDb().prepare('SELECT value FROM tweet_feed_meta WHERE key = ?').pluck().get(key) as string | undefined) ?? null;
}
function metaSet(key: string, value: string | null): void {
  if (value === null) getDb().prepare('DELETE FROM tweet_feed_meta WHERE key = ?').run(key);
  else getDb().prepare('INSERT INTO tweet_feed_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
}

/** The X account the token belongs to (stored at connect time). */
export function xUser(): XUser | null {
  const raw = metaGet(META_USER);
  if (!raw) return null;
  try { return JSON.parse(raw) as XUser; } catch { return null; }
}

/**
 * The callback: check the state, trade the code for tokens, remember who
 * logged in. Throws with a readable reason on any failure.
 */
export async function completeLogin(code: string, state: string, now = Date.now()): Promise<XUser> {
  const pending = pendingLogins.get(state);
  pendingLogins.delete(state);
  if (!pending || now - pending.at > LOGIN_TTL_MS) throw new Error('login state unknown or expired — start the X login again');
  if (!code) throw new Error('X sent no authorization code');
  const reply = parseTokenReply(await http.postForm(X_TOKEN_URL, {
    grant_type: 'authorization_code',
    code,
    redirect_uri: tweetFeedConfig.xRedirectUri,
    code_verifier: pending.verifier,
    client_id: tweetFeedConfig.xClientId,
  }, clientAuthHeaders()));
  storeTokens(reply, null, now);
  const me = await http.getJson(`${X_ME_URL}?user.fields=name`, { Authorization: `Bearer ${reply.access_token}` });
  const d = (typeof me === 'object' && me !== null ? (me as Record<string, unknown>).data : null) as Record<string, unknown> | null;
  const user: XUser = {
    id: d && (typeof d.id === 'string' || typeof d.id === 'number') ? String(d.id) : '',
    username: d && typeof d.username === 'string' ? d.username : '',
    name: d && typeof d.name === 'string' ? d.name : null,
  };
  if (!user.id) throw new Error('X did not say who logged in');
  metaSet(META_USER, JSON.stringify(user));
  console.log(`[tweet-feed] X API connected as @${user.username}`);
  return user;
}

/** A refresh in flight, so two polls don't both rotate the refresh token. */
let refreshing: Promise<string> | null = null;

/**
 * A valid user access token, refreshed when within a minute of expiry.
 * Throws XNotConnectedError when nothing is stored, Error when the refresh fails.
 */
export async function getXUserToken(now = Date.now()): Promise<string> {
  ensureTokenTable();
  const stored = loadToken(TOKEN_BROKER);
  if (!stored) throw new XNotConnectedError();
  if (stored.expires_at - now > REFRESH_SLACK_MS) return stored.access_token;
  if (!stored.refresh_token) throw new XNotConnectedError('the X API token expired and there is no refresh token — connect it again');
  if (!refreshing) {
    refreshing = (async () => {
      try {
        const reply = parseTokenReply(await http.postForm(X_TOKEN_URL, {
          grant_type: 'refresh_token',
          refresh_token: stored.refresh_token,
          client_id: tweetFeedConfig.xClientId,
        }, clientAuthHeaders()));
        storeTokens(reply, stored.refresh_token, now);
        return reply.access_token;
      } finally {
        refreshing = null;
      }
    })();
  }
  return refreshing;
}

export function xUserConnected(): boolean {
  try {
    ensureTokenTable();
    return loadToken(TOKEN_BROKER) !== null;
  } catch {
    return false;
  }
}

/** Revoke (best effort) and forget the token and the user. */
export async function disconnectX(): Promise<void> {
  ensureTokenTable();
  const stored = loadToken(TOKEN_BROKER);
  if (stored?.access_token && xAuthConfigured()) {
    try {
      await http.postForm(X_REVOKE_URL, { token: stored.access_token, token_type_hint: 'access_token', client_id: tweetFeedConfig.xClientId }, clientAuthHeaders());
    } catch (err) {
      console.warn('[tweet-feed] X token revoke failed (forgetting it anyway):', String(err));
    }
  }
  deleteToken(TOKEN_BROKER);
  metaSet(META_USER, null);
  metaSet(META_SCOPES, null);
}

/** Scopes X granted the stored token (null when it never said). */
export function xGrantedScopes(): string[] | null {
  const raw = metaGet(META_SCOPES);
  return raw ? raw.split(/\s+/).filter(Boolean) : null;
}

/** The stored token can post a thread with images (unknown grants count as no). */
export function xCanPost(): boolean {
  const granted = xGrantedScopes();
  return xUserConnected() && granted !== null && X_POST_SCOPES.every((s) => granted.includes(s));
}

export interface XStatus {
  /** X_CLIENT_ID is set. */
  configured: boolean;
  connected: boolean;
  user: XUser | null;
  /** ISO; the token refreshes itself while a refresh token is held. */
  expiresAt: string | null;
  hasRefreshToken: boolean;
  /** The callback URL to register on the X app. */
  redirectUri: string;
  scopes: string[];
  /** What X granted the stored token; null when unknown (connected before this was recorded). */
  grantedScopes: string[] | null;
  /** tweet.write + media.write granted — the Daily Five can post. */
  canPost: boolean;
}

export function xUserStatus(): XStatus {
  let stored: ReturnType<typeof loadToken> = null;
  try { ensureTokenTable(); stored = loadToken(TOKEN_BROKER); } catch { stored = null; }
  return {
    configured: xAuthConfigured(),
    connected: stored !== null,
    user: stored ? xUser() : null,
    expiresAt: stored ? new Date(stored.expires_at).toISOString() : null,
    hasRefreshToken: Boolean(stored?.refresh_token),
    redirectUri: tweetFeedConfig.xRedirectUri,
    scopes: X_SCOPES,
    grantedScopes: stored ? xGrantedScopes() : null,
    canPost: stored ? xCanPost() : false,
  };
}

/** Tests: forget pending logins. */
export function resetPendingLogins(): void {
  pendingLogins.clear();
}
