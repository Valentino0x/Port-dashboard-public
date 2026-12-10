/**
 * Server-Sent Events for the panel: every 'tweet:new' goes out as a `tweet`
 * event {type, handle, tweet, flows} to each connected client, optionally
 * filtered to a few handles (?source=a,b). A comment line every 25 s keeps
 * proxies from closing idle connections. Nothing here throws into the poller:
 * a client that can't be written to is dropped.
 */
import type { Request, Response } from 'express';
import { tweetFeedEvents, TweetNewEvent } from './poller';
import { tweetView } from './queries';

interface Client {
  res: Response;
  /** Lower-cased handles, or null for every source. */
  handles: Set<string> | null;
}

const PING_MS = 25_000;
const clients = new Set<Client>();
let ping: NodeJS.Timeout | null = null;
let bridged = false;

function write(res: Response, event: string, data: unknown): void {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

/** Fan one new tweet out to the subscribed clients. */
export function broadcastTweet(e: TweetNewEvent): void {
  if (!clients.size) return;
  const payload = { type: 'tweet', handle: e.source.handle, tweet: tweetView({ ...e.tweet, handle: e.source.handle, flow_count: e.flows.length }), flows: e.flows };
  const handle = e.source.handle.toLowerCase();
  for (const c of clients) {
    if (c.handles && !c.handles.has(handle)) continue;
    try { write(c.res, 'tweet', payload); } catch { clients.delete(c); }
  }
}

/** Subscribe to the poller once; the ping timer never keeps the process alive. */
export function startStream(): void {
  if (bridged) return;
  bridged = true;
  tweetFeedEvents.on('tweet:new', broadcastTweet);
  ping = setInterval(() => {
    for (const c of clients) {
      try { c.res.write(': ping\n\n'); } catch { clients.delete(c); }
    }
  }, PING_MS);
  ping.unref?.();
}

export function stopStream(): void {
  if (ping) clearInterval(ping);
  ping = null;
  for (const c of clients) { try { c.res.end(); } catch { /* gone */ } }
  clients.clear();
  if (bridged) tweetFeedEvents.off('tweet:new', broadcastTweet);
  bridged = false;
}

export function streamStatus(): { clients: number } {
  return { clients: clients.size };
}

/** GET /tweet-feed/api/stream?source=a,b */
export function sseHandler(req: Request, res: Response): void {
  startStream();
  const raw = typeof req.query.source === 'string' ? req.query.source : '';
  const handles = raw.trim()
    ? new Set(raw.split(',').map((s) => s.trim().replace(/^@/, '').toLowerCase()).filter(Boolean))
    : null;
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();
  const client: Client = { res, handles };
  clients.add(client);
  write(res, 'hello', { type: 'hello', at: new Date().toISOString(), sources: handles ? [...handles] : null });
  req.on('close', () => { clients.delete(client); });
}
