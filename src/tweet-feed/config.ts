/**
 * Tweet feed settings, read once at load like every other env-driven setting
 * (a change in .env needs a backend restart). The raw strings are declared in
 * src/config/env.ts; defaults and validation live here so a bad value can
 * never take the module down — it falls back to the default instead.
 *
 * Push alerts reuse the dashboard's relay (ALERT_WEBHOOK_URL, src/alerts/
 * engine.ts) through emitAlert — there is no second ntfy client or topic.
 * alertWebhookUrl is exposed only so the panel can say whether one is set.
 */
import { env } from '../config/env';

export interface TweetFeedConfig {
  /** Kill switch (TWEET_FEED_ENABLED). */
  enabled: boolean;
  /** Poll interval in seconds, applied to every source (TWEET_FEED_POLL_SEC). */
  pollSec: number;
  /** FixTweet API base, no trailing slash (FXTWITTER_BASE_URL). */
  fxtwitterBaseUrl: string;
  /** X API v2 bearer token; '' = discovery fallback disabled (X_BEARER_TOKEN). */
  xBearerToken: string;
  /** The dashboard's alert relay (ALERT_WEBHOOK_URL); '' = alerts stay in-app. */
  alertWebhookUrl: string;
  /** Phase 7: run news / chart posts through the model (TWEET_FEED_NEWS_EXTRACTION; also needs ANTHROPIC_API_KEY). */
  newsExtraction: boolean;
  /** Model for that (TWEET_FEED_NEWS_MODEL); a bulk extractor, so the small model by default. */
  newsModel: string;
  /** X developer app for the user-context reader (X_CLIENT_ID / X_CLIENT_SECRET); '' = not configured. */
  xClientId: string;
  xClientSecret: string;
  /** The callback registered on that app (X_REDIRECT_URI). */
  xRedirectUri: string;
}

export const DEFAULT_POLL_SEC = 180;
export const DEFAULT_FXTWITTER_BASE_URL = 'https://api.fxtwitter.com';
export const DEFAULT_NEWS_MODEL = 'claude-haiku-5-5';
export const DEFAULT_X_REDIRECT_URI = 'http://localhost:8080/tweet-feed/x/callback';

/** Positive whole seconds; anything else (blank, 0, negative, text) is the default. */
export function parsePollSec(raw: string | undefined): number {
  const s = (raw ?? '').trim();
  if (!/^\d+$/.test(s)) return DEFAULT_POLL_SEC;
  const n = Number(s);
  return n > 0 ? n : DEFAULT_POLL_SEC;
}

/** 0 / false / no / off (any case) disable; blank or anything else enables. */
export function parseEnabled(raw: string | undefined): boolean {
  return !['0', 'false', 'no', 'off'].includes((raw ?? '').trim().toLowerCase());
}

/** Default when blank; trailing slashes dropped so callers join paths with one '/'. */
export function parseBaseUrl(raw: string | undefined): string {
  const s = (raw ?? '').trim().replace(/\/+$/, '');
  return s || DEFAULT_FXTWITTER_BASE_URL;
}

export const tweetFeedConfig: TweetFeedConfig = {
  enabled: parseEnabled(env.TWEET_FEED_ENABLED),
  pollSec: parsePollSec(env.TWEET_FEED_POLL_SEC),
  fxtwitterBaseUrl: parseBaseUrl(env.FXTWITTER_BASE_URL),
  xBearerToken: env.X_BEARER_TOKEN.trim(),
  // The same variable src/alerts/engine.ts relays through — read, not re-declared.
  alertWebhookUrl: process.env.ALERT_WEBHOOK_URL ?? '',
  newsExtraction: parseEnabled(env.TWEET_FEED_NEWS_EXTRACTION),
  newsModel: env.TWEET_FEED_NEWS_MODEL.trim() || DEFAULT_NEWS_MODEL,
  xClientId: env.X_CLIENT_ID.trim(),
  xClientSecret: env.X_CLIENT_SECRET.trim(),
  xRedirectUri: env.X_REDIRECT_URI.trim() || DEFAULT_X_REDIRECT_URI,
};
