/**
 * Re-run the parser over stored tweets (their raw text and media count) and
 * rebuild flow_alerts — for after a parser fix, or after switching a source's
 * profile. Each source's *current* parser_profile is used, so moving an
 * account from 'generic' to a flow profile backfills its flow rows. One
 * transaction, so a crash mid-way leaves the old rows in place; never a
 * duplicate, because each tweet's rows are deleted and re-inserted together.
 *
 * Note for Phase 6: flow_alerts.id changes on reparse — anything keyed to a
 * flow line must use (tweet_id, line_no), not the row id.
 */
import { getDb } from '../db/schema';
import { replaceFlows, tweetsForReparse } from './db';
import { parseTweet, PROFILE_NAMES, PROFILES, TweetKind } from './parser';
import { SourceError } from './poller';

export interface ReparseResult {
  tweets: number;
  flows: number;
  kinds: Record<TweetKind, number>;
  /** Handles whose tweets were reparsed. */
  sources: string[];
  /** Tweets that could not be parsed (left as they were), as 'id: reason'. */
  errors: string[];
}

export function reparseTweets(handle?: string): ReparseResult {
  const rows = tweetsForReparse(handle);
  const unknown = [...new Set(rows.map((r) => r.parser_profile))].filter((p) => !PROFILES[p]);
  if (unknown.length) throw new SourceError(400, `unknown parser profile(s): ${unknown.join(', ')} (have ${PROFILE_NAMES.join(', ')})`);

  return getDb().transaction((): ReparseResult => {
    const out: ReparseResult = {
      tweets: 0, flows: 0, kinds: { flow: 0, news: 0, chart: 0, other: 0 },
      sources: [...new Set(rows.map((r) => r.handle))], errors: [],
    };
    for (const t of rows) {
      try {
        let mediaCount = 0;
        if (t.media_json) {
          const media: unknown = JSON.parse(t.media_json);
          mediaCount = Array.isArray(media) ? media.length : 0;
        }
        const parsed = parseTweet(t.text, { profile: t.parser_profile, tweetDate: t.created_at, mediaCount });
        out.flows += replaceFlows(t, parsed.kind, parsed.alerts);
        out.kinds[parsed.kind]++;
        out.tweets++;
      } catch (err) {
        out.errors.push(`${t.id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return out;
  })();
}
