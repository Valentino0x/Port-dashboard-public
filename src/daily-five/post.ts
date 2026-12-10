/**
 * Posting an approved Daily Five thread to X: each image goes up through
 * `POST /2/media/upload` (media.write), each post through `POST /2/tweets`
 * (tweet.write), every post after the first a reply to the one before.
 *
 * Idempotent by construction: `postedIds[i]` is saved as soon as post i
 * succeeds, so a failure mid-thread stops there and a retry resumes with the
 * next post (replying to the last one that went out) — never a double post.
 * Pay-per-use X API: about $0.015 a post; a link costs $0.20, so the thread
 * carries none.
 */
import fs from 'fs';
import path from 'path';
import { getXUserToken } from '../tweet-feed/xauth';
import { ThreadPost } from './types';
import { POST_MAX, xLength } from './write';

export const X_MEDIA_URL = 'https://api.x.com/2/media/upload';
export const X_TWEETS_URL = 'https://api.x.com/2/tweets';

export interface XPoster {
  uploadImage(file: string): Promise<string>;
  createPost(text: string, replyTo: string | null, mediaIds: string[]): Promise<string>;
}

function xError(status: number, body: unknown): string {
  const b = (body ?? {}) as { detail?: string; title?: string; errors?: { message?: string; detail?: string }[] };
  const msg = b.detail ?? b.errors?.map((e) => e.detail ?? e.message).filter(Boolean).join('; ') ?? b.title ?? '';
  return `X ${status}${msg ? `: ${msg}` : ''}`;
}

/** The real X API, as the logged-in owner. */
export function liveXPoster(): XPoster {
  return {
    async uploadImage(file) {
      const token = await getXUserToken();
      const form = new FormData();
      form.append('media', new Blob([fs.readFileSync(file)], { type: 'image/png' }), path.basename(file));
      form.append('media_category', 'tweet_image');
      const r = await fetch(X_MEDIA_URL, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form });
      const j = (await r.json().catch(() => null)) as { data?: { id?: string | number } } | null;
      if (!r.ok || !j?.data?.id) throw new Error(`image upload failed — ${xError(r.status, j)}`);
      return String(j.data.id);
    },
    async createPost(text, replyTo, mediaIds) {
      const token = await getXUserToken();
      const body: Record<string, unknown> = { text };
      if (replyTo) body.reply = { in_reply_to_tweet_id: replyTo };
      if (mediaIds.length) body.media = { media_ids: mediaIds };
      const r = await fetch(X_TWEETS_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const j = (await r.json().catch(() => null)) as { data?: { id?: string } } | null;
      if (!r.ok || !j?.data?.id) throw new Error(`post failed — ${xError(r.status, j)}`);
      return String(j.data.id);
    },
  };
}

/** Problems that stop a thread from going out at all. */
export function threadProblems(posts: ThreadPost[], dir: string): string[] {
  const out: string[] = [];
  if (posts.length === 0) out.push('the thread is empty');
  posts.forEach((p, i) => {
    const len = xLength(p.text);
    if (!p.text.trim()) out.push(`post ${i + 1} is empty`);
    if (len > POST_MAX) out.push(`post ${i + 1} is ${len} characters (max ${POST_MAX})`);
    if (/https?:\/\//.test(p.text)) out.push(`post ${i + 1} has a link (X charges $0.20 for a post with a link)`);
    if (p.media && !fs.existsSync(path.join(dir, p.media))) out.push(`post ${i + 1}'s image ${p.media} hasn't been rendered`);
  });
  return out;
}

export interface PostProgress {
  postedIds: (string | null)[];
  error: string | null;
}

/**
 * Post (or finish posting) a thread. `postedIds` is what earlier attempts
 * already put up; `save` is called after every post so progress survives a
 * crash. Returns the final ids and the first error, if any.
 */
export async function postThread(
  posts: ThreadPost[],
  dir: string,
  postedIds: (string | null)[],
  poster: XPoster,
  save: (ids: (string | null)[]) => void,
): Promise<PostProgress> {
  const ids = posts.map((_, i) => postedIds[i] ?? null);
  let replyTo: string | null = null;
  for (let i = 0; i < posts.length; i++) {
    if (ids[i]) { replyTo = ids[i]; continue; }
    try {
      const media = posts[i].media ? [await poster.uploadImage(path.join(dir, posts[i].media!))] : [];
      const id = await poster.createPost(posts[i].text, replyTo, media);
      ids[i] = id;
      replyTo = id;
      save(ids);
    } catch (err) {
      return { postedIds: ids, error: `post ${i + 1} of ${posts.length}: ${(err as Error).message}` };
    }
  }
  return { postedIds: ids, error: null };
}
