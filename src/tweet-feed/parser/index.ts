/**
 * parseTweet(text, { profile, tweetDate, mediaCount }) → { kind, alerts, cashtags }
 *
 * A pure function — no I/O, no clock — so it can be unit-tested line by line
 * and re-run over stored raw tweets after a parser fix. Profiles live beside
 * this file; adding a flow format is one profile file plus its tests.
 */
import { extractCashtags } from './cashtags';
import { ctlProfile } from './ctl';
import { tweetCalendarDate } from './expiry';
import { genericProfile } from './generic';
import { ParseOptions, ParseResult, ParserProfile } from './types';

export { classify } from './classify';
export type { FlowAlert, ParseOptions, ParseResult, ParserProfile, TweetKind } from './types';

export const PROFILES: Record<string, ParserProfile> = {
  [ctlProfile.name]: ctlProfile,
  [genericProfile.name]: genericProfile,
};

export const PROFILE_NAMES = Object.keys(PROFILES);

export class UnknownProfileError extends Error {}

export function parseTweet(text: string, opts: ParseOptions): ParseResult {
  const profile = PROFILES[opts.profile];
  if (!profile) throw new UnknownProfileError(`unknown parser profile "${opts.profile}" (have ${PROFILE_NAMES.join(', ')})`);
  const body = text ?? '';
  const alerts = profile.extractFlows(body, tweetCalendarDate(opts.tweetDate));
  return { kind: profile.classify(body, alerts.length, opts.mediaCount ?? 0), alerts, cashtags: extractCashtags(body) };
}
