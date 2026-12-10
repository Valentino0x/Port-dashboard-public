/**
 * The module's HTTP layer: axios, like the rest of src/, with the two
 * User-Agents the spec calls for, short timeouts, and errors that carry the
 * status so callers can tell "not found" from "down". Nothing here retries —
 * the poller's per-source backoff owns that.
 */
import axios, { AxiosError } from 'axios';

/** Descriptive UA for fxtwitter and the X API, the spec's wording. */
export const UA = 'portfolio-dashboard/1.0 (+personal use)';
/** A normal browser UA: the syndication endpoints answer bots with nothing. */
export const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

export const TIMEOUT_MS = 15_000;

export class HttpError extends Error {
  constructor(
    message: string,
    /** HTTP status, or null when the request never got an answer (DNS, timeout, reset). */
    readonly status: number | null,
    readonly url: string,
    /** The response body for an HTTP error, when there was one (fxtwitter's 404s explain themselves). */
    readonly body: unknown = null,
    /** Response headers, lower-cased keys (rate-limit headers on a 429). */
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

function flatHeaders(h: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof h !== 'object' || h === null) return out;
  for (const [k, v] of Object.entries(h as Record<string, unknown>)) {
    if (typeof v === 'string') out[k.toLowerCase()] = v;
    else if (Array.isArray(v)) out[k.toLowerCase()] = v.join(', ');
  }
  return out;
}

export interface GetOptions {
  headers?: Record<string, string>;
  timeoutMs?: number;
}

/** Host + path only, for messages: no query strings (tokens never live there, but keep it short anyway). */
function shortUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.host}${u.pathname}`;
  } catch {
    return url;
  }
}

async function get<T>(url: string, responseType: 'json' | 'text', opts: GetOptions): Promise<T> {
  try {
    const res = await axios.get(url, {
      headers: { 'User-Agent': UA, Accept: responseType === 'json' ? 'application/json' : 'text/html, application/json;q=0.9, */*;q=0.5', ...opts.headers },
      timeout: opts.timeoutMs ?? TIMEOUT_MS,
      responseType,
      // Keep text as text — axios would otherwise JSON.parse a body that happens to be JSON.
      transformResponse: responseType === 'text' ? (x: unknown) => x : undefined,
      validateStatus: () => true,
    });
    if (res.status >= 400) throw new HttpError(`HTTP ${res.status} from ${shortUrl(url)}`, res.status, url, res.data, flatHeaders(res.headers));
    return res.data as T;
  } catch (err) {
    if (err instanceof HttpError) throw err;
    const e = err as AxiosError;
    throw new HttpError(`${e.code ?? 'request failed'} for ${shortUrl(url)}: ${e.message}`, null, url);
  }
}

/** GET returning the parsed JSON body (or the raw string if the body isn't JSON). Any 4xx/5xx throws HttpError. */
export function getJson<T = unknown>(url: string, opts: GetOptions = {}): Promise<T> {
  return get<T>(url, 'json', opts);
}

/** GET returning the body as text. Any 4xx/5xx throws HttpError. */
export function getText(url: string, opts: GetOptions = {}): Promise<string> {
  return get<string>(url, 'text', opts).then((s) => (typeof s === 'string' ? s : s === null || s === undefined ? '' : JSON.stringify(s)));
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
