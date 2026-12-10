/**
 * Tweet feed module entry (README.md here). src/index.ts starts and stops the
 * module through these: the poller, the SSE stream, the alert rules, the
 * nightly outcomes job and the news extraction.
 */
import { startTweetAlerts, stopTweetAlerts } from './alerts';
import { startNewsExtraction, stopNewsExtraction } from './news';
import { startOutcomes, stopOutcomes } from './outcomes';
import { startTweetFeed as startPoller, stopTweetFeed as stopPoller } from './poller';
import { startStream, stopStream } from './stream';

export { tweetFeedEvents } from './poller';
export type { TweetNewEvent } from './poller';

export function startTweetFeed(): void {
  startPoller();
  startStream();
  startTweetAlerts();
  startOutcomes();
  startNewsExtraction();
}

export function stopTweetFeed(): void {
  stopNewsExtraction();
  stopOutcomes();
  stopTweetAlerts();
  stopPoller();
  stopStream();
}
