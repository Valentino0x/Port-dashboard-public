import axios from 'axios';
import { env } from '../../config/env';
import { saveToken, loadToken } from '../../db/tokens';

const AUTH_URL = 'https://api.schwabapi.com/v1/oauth/authorize';
const TOKEN_URL = 'https://api.schwabapi.com/v1/oauth/token';

export interface TokenData {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;       // Unix timestamp ms (access token, 30 min)
  refreshExpiresAt: number; // Unix timestamp ms (refresh token, 7 days)
}

let tokenData: TokenData | null = null;

/** Build the URL users visit to authorize the app via Schwab brokerage credentials. */
export function getAuthorizationUrl(): string {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: env.SCHWAB_APP_KEY,
    redirect_uri: env.SCHWAB_REDIRECT_URI,
  });
  return `${AUTH_URL}?${params.toString()}`;
}

function getBasicAuth(): string {
  return Buffer.from(`${env.SCHWAB_APP_KEY}:${env.SCHWAB_APP_SECRET}`).toString('base64');
}

/** Exchange authorization code for tokens. */
export async function exchangeCode(code: string): Promise<TokenData> {
  const response = await axios.post(TOKEN_URL, new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: env.SCHWAB_REDIRECT_URI,
  }).toString(), {
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: `Basic ${getBasicAuth()}`,
    },
    timeout: 10_000,
  });

  tokenData = {
    accessToken: response.data.access_token,
    refreshToken: response.data.refresh_token,
    expiresAt: Date.now() + response.data.expires_in * 1000,
    refreshExpiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000, // 7 days
  };

  persistToken();
  return tokenData;
}

/** Refresh the access token. */
export async function refreshAccessToken(): Promise<TokenData> {
  if (!tokenData?.refreshToken) {
    throw new Error('Schwab: No refresh token available. Re-authorize.');
  }

  if (Date.now() >= tokenData.refreshExpiresAt) {
    throw new Error('Schwab: Refresh token expired (7-day limit). Re-authorize.');
  }

  const response = await axios.post(TOKEN_URL, new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: tokenData.refreshToken,
  }).toString(), {
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: `Basic ${getBasicAuth()}`,
    },
    timeout: 10_000,
  });

  tokenData = {
    accessToken: response.data.access_token,
    refreshToken: response.data.refresh_token ?? tokenData.refreshToken,
    expiresAt: Date.now() + response.data.expires_in * 1000,
    refreshExpiresAt: tokenData.refreshExpiresAt, // Preserve original refresh expiry
  };

  persistToken();
  return tokenData;
}

// Single-flight refresh: positions, balances and option-chain calls all run in
// parallel, so near expiry many getAccessToken() callers would refresh at once,
// POSTing the same refresh token concurrently. Schwab rotates the refresh token
// on use, so the losers of that race fail. Share one refresh across the burst.
let refreshInFlight: Promise<TokenData> | null = null;

function refreshOnce(): Promise<TokenData> {
  if (!refreshInFlight) {
    refreshInFlight = refreshAccessToken().finally(() => { refreshInFlight = null; });
  }
  return refreshInFlight;
}

let lastRefreshAttempt = 0;
let lastRefreshError: string | null = null;
const REFRESH_BACKOFF_MS = 30_000;

/** Get a valid access token, refreshing if needed. */
export async function getAccessToken(): Promise<string> {
  if (!tokenData) {
    throw new Error('Schwab: Not authenticated. Visit auth URL first.');
  }

  // Refresh proactively 60 seconds before expiry
  if (Date.now() >= tokenData.expiresAt - 60_000) {
    if (lastRefreshError && Date.now() - lastRefreshAttempt < REFRESH_BACKOFF_MS) {
      throw new Error(`Schwab: refresh in backoff (${lastRefreshError})`);
    }
    lastRefreshAttempt = Date.now();
    try {
      await refreshOnce();
      if (lastRefreshError) {
        console.log('[auth] Schwab: refresh recovered');
      }
      lastRefreshError = null;
    } catch (err) {
      const msg = (err as Error).message;
      if (lastRefreshError !== msg) {
        console.warn(`[auth] Schwab: refresh failed — ${msg}`);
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
    throw new Error('Schwab: Not authenticated. Visit auth URL first.');
  }
  if (lastRefreshError && Date.now() - lastRefreshAttempt < REFRESH_BACKOFF_MS) {
    throw new Error(`Schwab: refresh in backoff (${lastRefreshError})`);
  }
  lastRefreshAttempt = Date.now();
  try {
    await refreshOnce();
    if (lastRefreshError) console.log('[auth] Schwab: refresh recovered');
    lastRefreshError = null;
    return tokenData.accessToken;
  } catch (err) {
    const msg = (err as Error).message;
    if (lastRefreshError !== msg) console.warn(`[auth] Schwab: refresh failed — ${msg}`);
    lastRefreshError = msg;
    throw err;
  }
}

export function isAuthenticated(): boolean {
  return tokenData !== null;
}

/**
 * True only if we hold a token whose refresh token has NOT passed Schwab's
 * 7-day expiry. Unlike isAuthenticated() — which merely checks a token object
 * exists and is used to gate fetch attempts — this reflects whether the
 * connection can actually refresh. /auth/status uses this so it doesn't show
 * green on a dead token (refresh tokens silently expire every 7 days).
 */
export function isConnectionHealthy(): boolean {
  return tokenData !== null && Date.now() < tokenData.refreshExpiresAt;
}

export function setTokenData(data: TokenData): void {
  tokenData = data;
}

export function getTokenData(): TokenData | null {
  return tokenData;
}

function persistToken(): void {
  if (!tokenData) return;
  saveToken('schwab', tokenData.accessToken, tokenData.refreshToken, tokenData.expiresAt, tokenData.refreshExpiresAt);
}

/** Restore token from database on startup. */
export function restoreToken(): boolean {
  const stored = loadToken('schwab');
  if (!stored) return false;

  // Check if refresh token is still valid
  if (stored.refresh_expires_at && Date.now() >= stored.refresh_expires_at) {
    return false;
  }

  tokenData = {
    accessToken: stored.access_token,
    refreshToken: stored.refresh_token,
    expiresAt: stored.expires_at,
    refreshExpiresAt: stored.refresh_expires_at ?? Date.now() + 7 * 24 * 60 * 60 * 1000,
  };
  return true;
}
