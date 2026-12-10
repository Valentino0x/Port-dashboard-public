import axios from 'axios';
import { env } from '../../config/env';
import { saveToken, loadToken } from '../../db/tokens';

const AUTH_URL = 'https://signin.tradestation.com/authorize';
const TOKEN_URL = 'https://signin.tradestation.com/oauth/token';
const SCOPES = 'openid profile offline_access MarketData ReadAccount';

export interface TokenData {
  accessToken: string;
  refreshToken: string;
  expiresAt: number; // Unix timestamp ms
}

let tokenData: TokenData | null = null;

/** Build the URL users visit to authorize the app. */
export function getAuthorizationUrl(): string {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: env.TS_API_KEY,
    redirect_uri: env.TS_REDIRECT_URI,
    audience: 'https://api.tradestation.com',
    scope: SCOPES,
  });
  return `${AUTH_URL}?${params.toString()}`;
}

/** Exchange authorization code for tokens. */
export async function exchangeCode(code: string): Promise<TokenData> {
  const response = await axios.post(TOKEN_URL, new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: env.TS_API_KEY,
    client_secret: env.TS_API_SECRET,
    code,
    redirect_uri: env.TS_REDIRECT_URI,
  }).toString(), {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    timeout: 10_000,
  });

  tokenData = {
    accessToken: response.data.access_token,
    refreshToken: response.data.refresh_token,
    expiresAt: Date.now() + response.data.expires_in * 1000,
  };

  persistToken();
  return tokenData;
}

/** Refresh the access token using the refresh token. */
export async function refreshAccessToken(): Promise<TokenData> {
  if (!tokenData?.refreshToken) {
    throw new Error('TradeStation: No refresh token available. Re-authorize.');
  }

  const response = await axios.post(TOKEN_URL, new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: env.TS_API_KEY,
    client_secret: env.TS_API_SECRET,
    refresh_token: tokenData.refreshToken,
  }).toString(), {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    // 10s timeout: signin.tradestation.com sometimes becomes unreachable
    // (CloudFront/network) which would otherwise hang every API call.
    timeout: 10_000,
  });

  tokenData = {
    accessToken: response.data.access_token,
    refreshToken: response.data.refresh_token ?? tokenData.refreshToken,
    expiresAt: Date.now() + response.data.expires_in * 1000,
  };

  persistToken();
  return tokenData;
}

// Single-flight refresh: the dashboard fires many TS calls in parallel
// (positions + balances across 3 accounts), and each request interceptor calls
// getAccessToken(). Near token expiry they'd all refresh at once, POSTing the
// SAME refresh token concurrently — TS rotates refresh tokens on use, so every
// POST after the first gets a stale token and fails (the intermittent
// "[ts-balances] Failed for <account>" axios errors). Collapsing the burst into
// one shared refresh eliminates the race.
let refreshInFlight: Promise<TokenData> | null = null;

function refreshOnce(): Promise<TokenData> {
  if (!refreshInFlight) {
    refreshInFlight = refreshAccessToken().finally(() => { refreshInFlight = null; });
  }
  return refreshInFlight;
}

// Circuit-breaker state: when refresh keeps failing (signin endpoint
// unreachable, refresh token revoked, etc.), back off so we don't try to
// refresh on every single getAccessToken call.
let lastRefreshAttempt = 0;
let lastRefreshError: string | null = null;
const REFRESH_BACKOFF_MS = 30_000;

/** Get a valid access token, refreshing if needed. */
export async function getAccessToken(): Promise<string> {
  if (!tokenData) {
    throw new Error('TradeStation: Not authenticated. Visit auth URL first.');
  }

  // Refresh proactively 60 seconds before expiry
  if (Date.now() >= tokenData.expiresAt - 60_000) {
    // Back off when refresh has been failing — every API call would
    // otherwise wait the full 10s axios timeout.
    if (lastRefreshError && Date.now() - lastRefreshAttempt < REFRESH_BACKOFF_MS) {
      throw new Error(`TradeStation: refresh in backoff (${lastRefreshError})`);
    }
    lastRefreshAttempt = Date.now();
    try {
      await refreshOnce();
      if (lastRefreshError) {
        console.log('[auth] TradeStation: refresh recovered');
      }
      lastRefreshError = null;
    } catch (err) {
      const msg = (err as Error).message;
      if (lastRefreshError !== msg) {
        console.warn(`[auth] TradeStation: refresh failed — ${msg}`);
      }
      lastRefreshError = msg;
      throw err;
    }
  }

  return tokenData!.accessToken;
}

/** Force a single-flight token refresh (e.g. after an unexpected 401), respecting backoff. */
export async function forceRefreshAccessToken(): Promise<string> {
  if (!tokenData) {
    throw new Error('TradeStation: Not authenticated. Visit auth URL first.');
  }
  if (lastRefreshError && Date.now() - lastRefreshAttempt < REFRESH_BACKOFF_MS) {
    throw new Error(`TradeStation: refresh in backoff (${lastRefreshError})`);
  }
  lastRefreshAttempt = Date.now();
  try {
    await refreshOnce();
    if (lastRefreshError) console.log('[auth] TradeStation: refresh recovered');
    lastRefreshError = null;
    return tokenData.accessToken;
  } catch (err) {
    const msg = (err as Error).message;
    if (lastRefreshError !== msg) console.warn(`[auth] TradeStation: refresh failed — ${msg}`);
    lastRefreshError = msg;
    throw err;
  }
}

export function isAuthenticated(): boolean {
  return tokenData !== null;
}

export function setTokenData(data: TokenData): void {
  tokenData = data;
}

export function getTokenData(): TokenData | null {
  return tokenData;
}

function persistToken(): void {
  if (!tokenData) return;
  saveToken('tradestation', tokenData.accessToken, tokenData.refreshToken, tokenData.expiresAt);
}

/** Restore token from database on startup. */
export function restoreToken(): boolean {
  const stored = loadToken('tradestation');
  if (!stored) return false;

  tokenData = {
    accessToken: stored.access_token,
    refreshToken: stored.refresh_token,
    expiresAt: stored.expires_at,
  };
  return true;
}
