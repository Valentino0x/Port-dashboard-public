import { TweetKind } from './types';

const URL = /https?:\/\/\S+/g;
/** A media post with one line at most this long is a chart, not news. */
const SHORT_LINE = 80;

/**
 * The classification every profile shares: flow if any line parsed; chart
 * when media carries at most a bare caption; other when there is nothing at
 * all; else news. A profile can override it.
 */
export function classify(text: string, flowCount: number, mediaCount: number): TweetKind {
  if (flowCount > 0) return 'flow';
  const lines = text.replace(URL, '').split(/\r\n?|\n/).map((l) => l.trim()).filter(Boolean);
  if (mediaCount > 0 && lines.length <= 1 && (lines[0]?.length ?? 0) <= SHORT_LINE) return 'chart';
  if (lines.length === 0) return 'other';
  return 'news';
}
