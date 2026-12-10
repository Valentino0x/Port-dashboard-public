/**
 * Turning what the three readers return into one shape, TweetInput, that the
 * poller stores. Pure functions — every one of them is testable on a saved
 * response and re-runnable over raw_json later.
 *
 *   fxtwitter   GET {FXTWITTER_BASE_URL}/{handle}/status/{id}  → { tweet: {...} }
 *   X API v2    GET /2/users/{id}/tweets                        → { data: [...], includes: {...} }
 *   browser     the UserTweets GraphQL response X's own front end fetches,
 *               captured by the desktop app's X reader for the protected
 *               accounts the owner follows (electron/x-reader.cjs).
 */

export type TweetSource = 'fxtwitter' | 'xapi' | 'browser';

export interface MediaItem {
  /** 'photo' | 'video' | 'gif' (anything else is passed through as X named it). */
  type: string;
  url: string;
  /** A still for videos/gifs; null for photos (the url is the image). */
  thumbnail: string | null;
}

/** One post, ready to parse and store. `id` is always a string — never a number. */
export interface TweetInput {
  id: string;
  /** Handle as posted — differs from the followed account on retweets and others' replies. */
  author: string;
  text: string;
  /** ISO 8601 UTC. */
  createdAt: string;
  url: string;
  media: MediaItem[];
  isRetweet: boolean;
  isReply: boolean;
  source: TweetSource;
  /** The reader's own object for this post, stored verbatim in raw_json. */
  raw: unknown;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : null);
const ID = /^\d{1,25}$/;

const MONTHS: Record<string, number> = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

/** Twitter's legacy timestamp, 'Fri Oct 24 13:05:12 +0000 2025', to ISO; also accepts ISO/RFC strings. */
export function twitterDateToIso(s: string): string | null {
  const m = /^\w{3} (\w{3}) (\d{1,2}) (\d{2}):(\d{2}):(\d{2}) ([+-])(\d{2})(\d{2}) (\d{4})$/.exec(s.trim());
  if (m) {
    const month = MONTHS[m[1].toLowerCase()];
    if (month === undefined) return null;
    const sign = m[6] === '-' ? -1 : 1;
    const offsetMin = sign * (Number(m[7]) * 60 + Number(m[8]));
    const utc = Date.UTC(Number(m[9]), month, Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5])) - offsetMin * 60_000;
    return new Date(utc).toISOString();
  }
  const t = new Date(s);
  return Number.isNaN(t.getTime()) ? null : t.toISOString();
}

function mediaType(raw: string | null): string {
  if (raw === 'animated_gif') return 'gif';
  return raw ?? 'photo';
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** X escapes &, < and > in post text (every reader; the GraphQL one most visibly). Decode so "S&amp;P" reads "S&P". */
export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, code: string) => {
    if (code[0] === '#') {
      const n = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[code.toLowerCase()] ?? m;
  });
}

// ── fxtwitter ──────────────────────────────────────────────────────────────

/**
 * fxtwitter's status response → TweetInput. `expectedId` is the id we asked
 * for and is what gets stored: the response's own id is checked against it so
 * a proxy that handed back a number (and lost precision) can't corrupt a row.
 */
export function normalizeFxTweet(json: unknown, sourceHandle: string, expectedId: string): TweetInput {
  const tweet = isObj(json) && isObj(json.tweet) ? json.tweet : null;
  if (!tweet) throw new Error('fxtwitter response has no tweet object');
  const gotId = str(tweet.id);
  if (gotId !== null && gotId !== expectedId) throw new Error(`fxtwitter returned tweet ${gotId}, expected ${expectedId}`);

  const author = isObj(tweet.author) ? tweet.author : {};
  const screenName = str(author.screen_name) ?? sourceHandle;
  const ts = typeof tweet.created_timestamp === 'number' ? new Date(tweet.created_timestamp * 1000).toISOString() : null;
  const createdAt = ts ?? (str(tweet.created_at) ? twitterDateToIso(str(tweet.created_at)!) : null);
  if (!createdAt) throw new Error('fxtwitter tweet has no readable created time');

  const rawText = isObj(tweet.raw_text) ? str(tweet.raw_text.text) : null;
  const text = decodeEntities(str(tweet.text) ?? rawText ?? '');

  const media: MediaItem[] = [];
  const all = isObj(tweet.media) && Array.isArray(tweet.media.all) ? tweet.media.all : [];
  for (const m of all) {
    if (!isObj(m)) continue;
    const url = str(m.url);
    if (!url) continue;
    media.push({ type: mediaType(str(m.type)), url, thumbnail: str(m.thumbnail_url) });
  }

  const isReply = tweet.replying_to != null || tweet.replying_to_status != null;
  const isRetweet = tweet.reposted_by != null || screenName.toLowerCase() !== sourceHandle.toLowerCase() || /^RT @/.test(text);

  return {
    id: expectedId,
    author: screenName,
    text,
    createdAt,
    url: str(tweet.url) ?? `https://x.com/${screenName}/status/${expectedId}`,
    media,
    isRetweet,
    isReply,
    source: 'fxtwitter',
    raw: json,
  };
}

// ── X API v2 ───────────────────────────────────────────────────────────────

export interface XTweet {
  id: string;
  text: string;
  created_at?: string;
  author_id?: string;
  in_reply_to_user_id?: string;
  referenced_tweets?: { type: string; id: string }[];
  attachments?: { media_keys?: string[] };
}

export interface XMedia {
  media_key: string;
  type: string;
  url?: string;
  preview_image_url?: string;
}

export interface XTimeline {
  /** Newest first, as the API lists them. */
  ids: string[];
  tweets: Map<string, XTweet>;
  media: Map<string, XMedia>;
  /** author_id → username. */
  users: Map<string, string>;
}

/** `GET /2/users/{id}/tweets` with expansions → the pieces the poller needs. Tolerates a missing `includes`. */
export function parseXTimeline(json: unknown): XTimeline {
  const out: XTimeline = { ids: [], tweets: new Map(), media: new Map(), users: new Map() };
  if (!isObj(json)) return out;
  const data = Array.isArray(json.data) ? json.data : [];
  for (const t of data) {
    if (!isObj(t)) continue;
    const id = str(t.id);
    if (!id || !ID.test(id) || out.tweets.has(id)) continue;
    out.ids.push(id);
    out.tweets.set(id, { ...(t as object), id, text: str(t.text) ?? '' } as XTweet);
  }
  const includes = isObj(json.includes) ? json.includes : {};
  for (const m of Array.isArray(includes.media) ? includes.media : []) {
    if (isObj(m) && typeof m.media_key === 'string') out.media.set(m.media_key, m as unknown as XMedia);
  }
  for (const u of Array.isArray(includes.users) ? includes.users : []) {
    if (isObj(u) && typeof u.id === 'string' && typeof u.username === 'string') out.users.set(u.id, u.username);
  }
  return out;
}

export function normalizeXTweet(t: XTweet, tl: XTimeline, sourceHandle: string): TweetInput {
  const author = (t.author_id && tl.users.get(t.author_id)) || sourceHandle;
  const createdAt = t.created_at ? twitterDateToIso(t.created_at) : null;
  if (!createdAt) throw new Error(`X API tweet ${t.id} has no readable created_at`);
  const media: MediaItem[] = [];
  for (const key of t.attachments?.media_keys ?? []) {
    const m = tl.media.get(key);
    if (!m) continue;
    const url = m.url ?? m.preview_image_url;
    if (!url) continue;
    media.push({ type: mediaType(m.type), url, thumbnail: m.type === 'photo' ? null : m.preview_image_url ?? null });
  }
  const refs = t.referenced_tweets ?? [];
  const text = decodeEntities(t.text);
  return {
    id: t.id,
    author,
    text,
    createdAt,
    url: `https://x.com/${author}/status/${t.id}`,
    media,
    isRetweet: refs.some((r) => r.type === 'retweeted') || /^RT @/.test(text) || author.toLowerCase() !== sourceHandle.toLowerCase(),
    isReply: refs.some((r) => r.type === 'replied_to') || t.in_reply_to_user_id != null,
    source: 'xapi',
    raw: t,
  };
}

// ── Browser reader: X's own UserTweets GraphQL response ────────────────────

/**
 * The timeline X's front end fetches when a profile page opens. Its exact
 * nesting (instructions → entries → itemContent → tweet_results → result)
 * shifts between front-end releases, so rather than follow one path this walks
 * the whole tree for tweet objects: anything with `__typename: 'Tweet'`, or a
 * `rest_id` beside a `legacy.full_text`. A `TweetWithVisibilityResults`
 * wrapper is unwrapped. Once a tweet is found its insides are not searched,
 * so the original inside a retweet or a quote is not stored as its own row.
 */
export function tweetsFromGraphql(payload: unknown, sourceHandle: string): TweetInput[] {
  const found: TweetInput[] = [];
  const seen = new Set<string>();
  const walk = (node: unknown, depth: number): void => {
    if (depth > 40 || node === null || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const n of node) walk(n, depth + 1); return; }
    const o = node as Record<string, unknown>;
    if (o.__typename === 'TweetWithVisibilityResults' && isObj(o.tweet)) { walk(o.tweet, depth + 1); return; }
    const legacy = isObj(o.legacy) ? o.legacy : null;
    const looksLikeTweet = o.__typename === 'Tweet' || (legacy !== null && typeof legacy.full_text === 'string' && str(o.rest_id ?? legacy.id_str) !== null);
    if (looksLikeTweet && legacy) {
      const t = graphqlTweet(o, legacy, sourceHandle);
      if (t && !seen.has(t.id)) { seen.add(t.id); found.push(t); }
      return;
    }
    for (const v of Object.values(o)) walk(v, depth + 1);
  };
  walk(payload, 0);
  return found;
}

function graphqlTweet(o: Record<string, unknown>, legacy: Record<string, unknown>, sourceHandle: string): TweetInput | null {
  const id = str(o.rest_id) ?? str(legacy.id_str);
  if (!id || !ID.test(id)) return null;
  const createdAt = typeof legacy.created_at === 'string' ? twitterDateToIso(legacy.created_at) : null;
  if (!createdAt) return null;

  // Author: core.user_results.result.legacy.screen_name, or .core.screen_name on newer payloads.
  let author = sourceHandle;
  const userResult = isObj(o.core) && isObj(o.core.user_results) && isObj(o.core.user_results.result) ? o.core.user_results.result : null;
  if (userResult) {
    const fromLegacy = isObj(userResult.legacy) ? str(userResult.legacy.screen_name) : null;
    const fromCore = isObj(userResult.core) ? str(userResult.core.screen_name) : null;
    author = fromLegacy ?? fromCore ?? author;
  }

  // Long posts carry the full text in note_tweet; legacy.full_text is then truncated.
  let text = typeof legacy.full_text === 'string' ? legacy.full_text : '';
  const note = isObj(o.note_tweet) && isObj(o.note_tweet.note_tweet_results) && isObj(o.note_tweet.note_tweet_results.result)
    ? str(o.note_tweet.note_tweet_results.result.text) : null;
  if (note) text = note;
  text = decodeEntities(text);

  const media: MediaItem[] = [];
  const ext = isObj(legacy.extended_entities) && Array.isArray(legacy.extended_entities.media) ? legacy.extended_entities.media : null;
  const ents = isObj(legacy.entities) && Array.isArray(legacy.entities.media) ? legacy.entities.media : [];
  for (const m of ext ?? ents) {
    if (!isObj(m)) continue;
    const still = str(m.media_url_https) ?? str(m.media_url);
    const type = mediaType(str(m.type));
    let url = still;
    if (type !== 'photo' && isObj(m.video_info) && Array.isArray(m.video_info.variants)) {
      const mp4s = m.video_info.variants.filter((v): v is Record<string, unknown> => isObj(v) && v.content_type === 'video/mp4' && typeof v.url === 'string');
      mp4s.sort((a, b) => Number(b.bitrate ?? 0) - Number(a.bitrate ?? 0));
      if (mp4s[0]) url = mp4s[0].url as string;
    }
    if (!url) continue;
    media.push({ type, url, thumbnail: type === 'photo' ? null : still });
  }

  return {
    id,
    author,
    text,
    createdAt,
    url: `https://x.com/${author}/status/${id}`,
    media,
    isRetweet: legacy.retweeted_status_result != null || /^RT @/.test(text) || author.toLowerCase() !== sourceHandle.toLowerCase(),
    isReply: str(legacy.in_reply_to_status_id_str) !== null,
    source: 'browser',
    raw: o,
  };
}
