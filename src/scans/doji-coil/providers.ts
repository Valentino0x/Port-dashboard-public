/**
 * Metadata providers for the two columns that can't be derived from price:
 * next earnings date and the options note.
 *
 * Earnings, in order (each fills only what the previous left blank):
 *   1. data/earnings.json — { "SEI": "2026-11-02", ... }, user-maintained.
 *   2. Idea Engine workups — next_earnings_date captured by the on-demand
 *      full workup, kept only while it is still in the future.
 *   3. JACK's earnings calendar (src/jack/earnings.ts — Nasdaq's public
 *      calendar, refreshed by the backend).
 *   4. Finnhub earnings calendar, when FINNHUB_TOKEN is set.
 *
 * Options notes read data/options-notes.json — { "QUBT": "Bullish options
 * support" }. Point a sweep-detection job at that file to feed the column.
 */
import { readFile } from 'node:fs/promises';
import path from 'path';
import { getDb } from '../../db/schema';
import { nextEarnings } from '../../jack/earnings';
import { GetMeta } from './scan';

export const DATA_DIR = path.resolve(__dirname, '../../../data');
export const EARNINGS_JSON = path.join(DATA_DIR, 'earnings.json');
export const OPTIONS_NOTES_JSON = path.join(DATA_DIR, 'options-notes.json');

async function readJsonMap(file: string): Promise<Record<string, string>> {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string' && v.trim()) out[k.toUpperCase()] = v.trim();
    }
    return out;
  } catch {
    return {}; // absent or malformed is fine — the column just shows a dash
  }
}

export function makeJsonMeta(file: string): GetMeta {
  return async (symbols) => {
    const map = await readJsonMap(file);
    const out: Record<string, string> = {};
    for (const s of symbols) if (map[s]) out[s] = map[s];
    return out;
  };
}

const todayYmd = () => new Date().toISOString().slice(0, 10);

/** Next-earnings dates recorded by Idea Engine workups, newest per ticker. */
export const workupEarnings: GetMeta = async (symbols) => {
  const out: Record<string, string> = {};
  if (symbols.length === 0) return out;
  const today = todayYmd();
  const rows = getDb()
    .prepare('SELECT ticker, workup_json FROM idea_hits WHERE workup_json IS NOT NULL ORDER BY workup_at DESC, id DESC')
    .all() as { ticker: string; workup_json: string }[];
  const want = new Set(symbols);
  for (const r of rows) {
    if (!want.has(r.ticker) || out[r.ticker]) continue;
    try {
      const d = (JSON.parse(r.workup_json) as { next_earnings_date?: string | null }).next_earnings_date;
      if (d && /^\d{4}-\d{2}-\d{2}$/.test(d) && d >= today) out[r.ticker] = d;
    } catch { /* skip malformed */ }
  }
  return out;
};

/** JACK's stored Nasdaq calendar (empty until the backend has fetched it). */
export const jackEarnings: GetMeta = async (symbols) => {
  const out: Record<string, string> = {};
  for (const s of symbols) {
    try {
      const n = nextEarnings(s);
      if (n && n.source === 'nasdaq') out[s] = n.date;
    } catch { /* table missing on an old DB: leave blank */ }
  }
  return out;
};

export function makeFinnhubEarnings(token: string, { horizonDays = 120 } = {}): GetMeta {
  return async (symbols) => {
    const from = todayYmd();
    const to = new Date(Date.now() + horizonDays * 86_400_000).toISOString().slice(0, 10);
    const out: Record<string, string> = {};
    for (const s of symbols) {
      const url = `https://finnhub.io/api/v1/calendar/earnings?from=${from}&to=${to}&symbol=${encodeURIComponent(s)}&token=${encodeURIComponent(token)}`;
      try {
        const res = await fetch(url);
        if (!res.ok) continue;
        const json = (await res.json()) as { earningsCalendar?: { date: string }[] };
        const next = (json.earningsCalendar ?? []).map((e) => e.date).sort()[0];
        if (next) out[s] = next;
      } catch { /* leave blank */ }
    }
    return out;
  };
}

/** Chain several providers; each only fills symbols still missing. */
export function chainMeta(...providers: (GetMeta | null)[]): GetMeta {
  const list = providers.filter((p): p is GetMeta => p !== null);
  return async (symbols) => {
    const out: Record<string, string> = {};
    for (const p of list) {
      const missing = symbols.filter((s) => !out[s]);
      if (!missing.length) break;
      Object.assign(out, await p(missing));
    }
    return out;
  };
}

export function defaultEarnings(finnhubToken?: string): GetMeta {
  return chainMeta(
    makeJsonMeta(EARNINGS_JSON),
    workupEarnings,
    jackEarnings,
    finnhubToken ? makeFinnhubEarnings(finnhubToken) : null,
  );
}

export const defaultOptionsNotes: GetMeta = makeJsonMeta(OPTIONS_NOTES_JSON);
