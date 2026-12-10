/**
 * TradeStation barcharts for the research store: the request, its error
 * classes, and parsing. Requests go through the existing helper (tsGet,
 * src/brokers/tradestation/client.ts, which carries the backend's token), and
 * callers wrap every one in withTsBackoff (runner.ts). A BarFetcher can be
 * injected for tests, in the src/playbook/bars.ts pattern (opts.fetcher, or
 * setResearchFetcher for the router tests).
 *
 * TradeStation stamps a bar with its END. Daily bars are kept by their date;
 * intraday bars are stored by their START (end − the bar size: 15-minute bars
 * are uniform in both the regular stock session and the Globex session).
 */
import { isAuthenticated as tsAuthed } from '../../brokers/tradestation/auth';
import { tsGet } from '../../brokers/tradestation/client';
import type { DailyLike, RBar } from '../store/pack';

/** One bar as TradeStation's barcharts send it (values often arrive as strings). */
export interface RawBar {
  TimeStamp: string;
  Open: string | number;
  High: string | number;
  Low: string | number;
  Close: string | number;
  TotalVolume: string | number;
  /** 'Open' on the bar still forming, 'Closed' otherwise. */
  BarStatus?: string;
  [k: string]: unknown;
}

/**
 * The raw request: one barcharts call, resolving to its `Bars` array (empty
 * when none), or throwing an axios-style error (`{ response: { status,
 * headers } }`). Callers wrap it in withTsBackoff; a fetcher never retries.
 */
export type BarFetcher = (wire: string, params: Record<string, string>) => Promise<RawBar[]>;

/** A 200 whose body is an error (no such symbol, not entitled). */
export class BodyError extends Error {
  constructor(message: string) { super(message); }
}

function bodyError(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null;
  const d = data as { Error?: unknown; Message?: unknown; Errors?: unknown };
  if (typeof d.Error === 'string' && d.Error) return typeof d.Message === 'string' && d.Message ? `${d.Error}: ${d.Message}` : d.Error;
  if (Array.isArray(d.Errors) && d.Errors.length) {
    const e = d.Errors[0] as { Error?: unknown; Message?: unknown };
    if (typeof e?.Error === 'string' && e.Error) return e.Error;
    if (typeof e?.Message === 'string' && e.Message) return e.Message;
  }
  return null;
}

/** Long enough for a 57,600-bar page (tens of MB of JSON); the client's default 8 s is for the dashboard's small calls. */
export const REQUEST_TIMEOUT_MS = 180_000;

const tsFetcher: BarFetcher = async (wire, params) => {
  const data = await tsGet<{ Bars?: RawBar[] } & Record<string, unknown>>(`/marketdata/barcharts/${encodeURIComponent(wire)}`, {
    params, timeout: REQUEST_TIMEOUT_MS,
  });
  const bars = Array.isArray(data?.Bars) ? data.Bars : [];
  if (!bars.length) {
    const err = bodyError(data);
    if (err) throw new BodyError(err);
  }
  return bars;
};

let injected: BarFetcher | null = null;

/** Tests only: the fetcher every research request uses when none is passed (null restores TradeStation). */
export function setResearchFetcher(f: BarFetcher | null): void {
  injected = f;
}

/** The fetcher to use: an explicit one, the test default, else TradeStation while it is authorized (null otherwise). */
export function researchFetcher(explicit?: BarFetcher | null): BarFetcher | null {
  return explicit ?? injected ?? (tsAuthed() ? tsFetcher : null);
}

// ── Error classes ──

export type Failure = { kind: 'refused' | 'failed'; status: number | null; message: string };

const REFUSED_STATUS = new Set([400, 403, 404, 410, 422]);
const REFUSED_TEXT = /not\s*entitled|not\s*found|invalid\s*symbol|no\s*data/i;

/**
 * Refused = TradeStation has nothing for this symbol (400/403/404/410/422, or a
 * body error that says so): not retried, not counted as a job failure.
 * Failed = anything else (5xx, network, 401, a 429 past the backoff).
 */
export function classify(e: unknown): Failure {
  if (e instanceof BodyError) return { kind: 'refused', status: 200, message: e.message };
  const r = (e as { response?: { status?: unknown; data?: unknown } } | null)?.response;
  const status = typeof r?.status === 'number' ? r.status : null;
  const msg = bodyError(r?.data);
  const message = msg ? `HTTP ${status}: ${msg}` : status ? `HTTP ${status}` : e instanceof Error ? e.message : String(e);
  if (status !== null && (REFUSED_STATUS.has(status) || (status >= 400 && status < 500 && status !== 401 && status !== 429 && !!msg && REFUSED_TEXT.test(msg)))) {
    return { kind: 'refused', status, message };
  }
  return { kind: 'failed', status, message };
}

export const httpStatusOf = (e: unknown): number | null => {
  if (e instanceof BodyError) return 200;
  const s = (e as { response?: { status?: unknown } } | null)?.response?.status;
  return typeof s === 'number' ? s : null;
};

// ── Parsing ──

const num = (v: unknown): number => Number(v);

/** Daily bars, by date, oldest first, one per date (the last wins); rows without a date or a close are dropped. */
export function parseDaily(raw: RawBar[]): DailyLike[] {
  const byDate = new Map<string, DailyLike>();
  for (const r of raw) {
    const date = String(r.TimeStamp ?? '').slice(0, 10);
    const close = num(r.Close);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(close)) continue;
    byDate.set(date, { date, open: num(r.Open), high: num(r.High), low: num(r.Low), close, volume: Number.isFinite(num(r.TotalVolume)) ? num(r.TotalVolume) : 0 });
  }
  return [...byDate.values()].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

/**
 * Intraday bars of `minutes` each, by START (end − minutes), oldest first.
 * The bar still forming is dropped (BarStatus 'Open', or an end after `nowMs`),
 * so a fetch never stores a partial bar.
 */
export function parseIntraday(raw: RawBar[], minutes: number, nowMs: number): RBar[] {
  const byT = new Map<number, RBar>();
  for (const r of raw) {
    const end = Date.parse(String(r.TimeStamp ?? ''));
    const c = num(r.Close);
    if (!Number.isFinite(end) || !Number.isFinite(c)) continue;
    if (r.BarStatus === 'Open' || end > nowMs) continue;
    const t = end - minutes * 60_000;
    byT.set(t, { t, o: num(r.Open), h: num(r.High), l: num(r.Low), c, v: Number.isFinite(num(r.TotalVolume)) ? num(r.TotalVolume) : 0 });
  }
  return [...byT.values()].sort((a, b) => a.t - b.t);
}

/** TradeStation's date parameters: ISO UTC without milliseconds. */
export const tsIso = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
