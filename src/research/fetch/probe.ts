/**
 * The research store's probe: 17 read-only barcharts GETs, run once on
 * demand (POST /api/research/bars/probe) inside the backend, to learn what the
 * fetch job can rely on. Results go to rb_meta ('probe'); the raw native bars
 * and the 15-minute bars under them are saved as fixtures for the resampler's
 * parity test, in data/research/probe/ beside the store (never the repo's
 * tracked tree: untracked files there would block a hand-off and a pull; the
 * integrator copies a small set into tests/fixtures/research-probe/ by hand).
 *
 *  (a) 15-minute depth: barsback 57,600 for SPY, NVDA, CRWV (a 2025 IPO), @NQ
 *      and @GC, then one page older with lastdate = the first page's oldest bar
 *      START, to see whether more exists, how an exhausted history answers,
 *      and how lastdate is read: the older page is kept whole and its newest
 *      bar END compared with that start (equal = inclusive; one bar short =
 *      exclusive; bars at or after it = read against bar starts). The fetch
 *      job asks the stored edge + 30 minutes either way (10 requests);
 *  (b) native 60- and 240-minute bars, about two weeks, for SPY and @NQ,
 *      compared bar by bar with the local resampler over (a)'s 15-minute bars
 *      (4 requests);
 *  (c) 1-minute depth on SPY: barsback 57,600 and one page older (2 requests);
 *  (d) the session template: (a) asks SPY with no template; one more request
 *      with sessiontemplate=Default shows whether that is the regular session.
 *      Stocks must be regular session, futures Globex (no template). Asked
 *      right after (a), so (b)'s SPY bars come with the template the job will
 *      send.
 */
import fs from 'fs';
import path from 'path';
import { etWallToUtcMs } from '../../util/et-wall';
import { setMeta } from '../store/db';
import { RBar } from '../store/pack';
import {
  NativeBar, ParityReport, STOCK_CLOSE, STOCK_OPEN, compareWithNative, etParts, resampleIntraday, sessionKindOf,
} from '../store/resample';
import type { SymbolKind } from '../store/store';
import { Runner, StopRequested } from './runner';
import { RawBar, classify, parseIntraday, tsIso } from './tradestation';

export const PROBE_META_KEY = 'probe';

export const PROBE_M15: { symbol: string; wire: string; kind: SymbolKind }[] = [
  { symbol: 'SPY', wire: 'SPY', kind: 'etf' },
  { symbol: 'NVDA', wire: 'NVDA', kind: 'stock' },
  { symbol: 'CRWV', wire: 'CRWV', kind: 'stock' },
  { symbol: '/NQ', wire: '@NQ', kind: 'future' },
  { symbol: '/GC', wire: '@GC', kind: 'future' },
];
/** About two weeks of native bars: SPY 7 / 2 bars a session, @NQ 23 / 6. */
export const PROBE_NATIVE: { symbol: string; wire: string; kind: SymbolKind; barsback: Record<60 | 240, number> }[] = [
  { symbol: 'SPY', wire: 'SPY', kind: 'etf', barsback: { 60: 70, 240: 20 } },
  { symbol: '/NQ', wire: '@NQ', kind: 'future', barsback: { 60: 230, 240: 60 } },
];
/** Symbols whose (a) result measures how deep TradeStation's 15-minute history goes (CRWV only shows a young listing). */
const DEPTH_STOCKS = ['SPY', 'NVDA'];
const DEPTH_FUTURES = ['/NQ', '/GC'];
// 1-minute pages stay at 57,600 bars (57,600 minutes); 15-minute pages are capped by
// TradeStation's 500,000-minute intraday limit (M15_BARS_BACK = 33,333).
const PAGE = 57_600;
const PAGE_15 = Math.floor(500_000 / 15); // = M15_BARS_BACK in job.ts (not imported: job.ts imports this file's neighbours)

export interface ProbeSeries {
  wire: string;
  kind: SymbolKind;
  count: number;
  /** Oldest / newest bar START (ISO). */
  first: string | null;
  last: string | null;
  /** The page older than `first` (null when the first page was empty or failed). */
  older: OlderPage | null;
  /** Whether bars older than the first page exist. */
  more: boolean | null;
  /** Stocks: the ET time of day the bars span (bar starts .. ends). */
  hours?: { from: string; to: string; regularOnly: boolean };
  error?: string;
}

/** The page asked with lastdate = the first page's oldest bar START, kept whole. */
export interface OlderPage {
  /** Bars it returned (none filtered away). */
  count: number;
  /** Its oldest / newest bar START. */
  first: string | null;
  last: string | null;
  /** Its bars starting at or after the first page's oldest start (> 0: lastdate read against bar starts). */
  overlap: number;
  /** Its newest bar END, and the first page's oldest bar START it is compared with. */
  newestEnd: string | null;
  firstStart: string;
  /** newestEnd = firstStart: a bar ending exactly at lastdate is included (inclusive). */
  endEqualsStart: boolean | null;
  /** Whole bars between the two pages (0 contiguous, 1 = lastdate exclusive); null without bars. */
  gapBars: number | null;
  error?: string;
}

export type LastdateReading = 'inclusive' | 'exclusive' | 'by-start' | 'mixed' | 'unknown';

export interface ProbeParity {
  wire: string;
  interval: 60 | 240;
  count: number;
  first: string | null;
  last: string | null;
  parity: (Omit<ParityReport, 'unmatched' | 'mismatched'> & { unmatched: number; mismatched: number; examples: string[] }) | null;
  error?: string;
}

export interface ProbeResult {
  v: 1;
  startedAt: string;
  finishedAt: string;
  requests: number;
  throttled: number;
  m15: Record<string, ProbeSeries>;
  native: Record<string, ProbeParity>;
  m1: ProbeSeries | null;
  sessionTemplate: {
    noParam: { from: string; to: string; regularOnly: boolean } | null;
    explicit: { value: string; count: number; from: string | null; to: string | null; regularOnly: boolean | null; error?: string };
    /** Whether a template giving stocks' regular session was found, and the value to send (null = send none). */
    found: boolean;
    value: string | null;
  };
  depth: {
    stock: { oldest: string | null; exhausted: boolean | null };
    future: { oldest: string | null; exhausted: boolean | null };
  };
  /** How TradeStation read lastdate on the older pages (each observation, and their verdict). */
  lastdate: { reading: LastdateReading; observations: { series: string; endEqualsStart: boolean | null; gapBars: number | null; overlap: number }[] };
  fixtures: { dir: string; files: string[] } | null;
  errors: string[];
}

/** The older page's record against the first page's oldest start (`minutes` = the bar size). */
export function olderPageOf(raw: RawBar[], firstStartMs: number, minutes: number, nowMs: number): OlderPage {
  const bars = parseIntraday(raw, minutes, nowMs);
  const newest = bars[bars.length - 1];
  const newestEnd = newest ? newest.t + minutes * 60_000 : null;
  return {
    count: raw.length,
    first: isoOr(bars[0]?.t),
    last: isoOr(newest?.t),
    overlap: bars.filter((b) => b.t >= firstStartMs).length,
    newestEnd: newestEnd === null ? null : new Date(newestEnd).toISOString(),
    firstStart: new Date(firstStartMs).toISOString(),
    endEqualsStart: newestEnd === null ? null : newestEnd === firstStartMs,
    gapBars: newestEnd === null ? null : Math.round((firstStartMs - newestEnd) / (minutes * 60_000)),
  };
}

type Observation = { endEqualsStart: boolean | null; gapBars: number | null; overlap: number };

/** The reading the observations agree on: inclusive (end = start), exclusive (one bar short), by-start (an overlap). */
export function lastdateReading(obs: Observation[]): LastdateReading {
  const one = (o: Observation): LastdateReading | null =>
    o.overlap > 0 ? 'by-start' : o.endEqualsStart ? 'inclusive' : o.gapBars === 1 ? 'exclusive' : null;
  const seen = [...new Set(obs.map(one).filter((x): x is LastdateReading => x !== null))];
  return seen.length === 0 ? 'unknown' : seen.length === 1 ? seen[0] : 'mixed';
}

const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

/** The ET time-of-day span of 15-minute bars (by start; end = start + 15 min), and whether all sit in 9:30-16:00. */
export function hoursOf(bars: RBar[], minutes = 15): { from: string; to: string; regularOnly: boolean } | null {
  if (!bars.length) return null;
  let lo = Infinity;
  let hi = -Infinity;
  let regular = true;
  for (const b of bars) {
    const m = etParts(b.t).minute;
    lo = Math.min(lo, m);
    hi = Math.max(hi, m + minutes);
    if (m < STOCK_OPEN || m + minutes > STOCK_CLOSE) regular = false;
  }
  return { from: hhmm(lo), to: hhmm(Math.min(hi, 24 * 60)), regularOnly: regular };
}

const isoOr = (ms: number | undefined) => (ms === undefined ? null : new Date(ms).toISOString());

function nativeOf(raw: RawBar[], nowMs: number): NativeBar[] {
  const out: NativeBar[] = [];
  for (const r of raw) {
    const end = Date.parse(String(r.TimeStamp ?? ''));
    const c = Number(r.Close);
    if (!Number.isFinite(end) || !Number.isFinite(c) || r.BarStatus === 'Open' || end > nowMs) continue;
    out.push({ end, o: Number(r.Open), h: Number(r.High), l: Number(r.Low), c, v: Number(r.TotalVolume) || 0 });
  }
  return out.sort((a, b) => a.end - b.end);
}

function writeFixture(dir: string, name: string, body: unknown, files: string[]): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), `${JSON.stringify(body, null, 1)}\n`);
  files.push(name);
}

function lastdateOf(m15: Record<string, ProbeSeries>, m1: ProbeSeries | null): ProbeResult['lastdate'] {
  const series: [string, ProbeSeries][] = [...Object.entries(m15).map(([k, v]): [string, ProbeSeries] => [`${k} 15m`, v]), ...(m1 ? [['SPY 1m', m1] as [string, ProbeSeries]] : [])];
  const observations = series
    .filter(([, v]) => v.older && !v.older.error && v.older.count > 0)
    .map(([name, v]) => ({ series: name, endEqualsStart: v.older!.endEqualsStart, gapBars: v.older!.gapBars, overlap: v.older!.overlap }));
  return { reading: lastdateReading(observations), observations };
}

/** Run the probe's requests through `runner` (pauses off; the route refuses a probe in a pause window). */
export async function runProbe(runner: Runner, opts: { fixtureDir: string | null }): Promise<ProbeResult> {
  const now = () => runner.deps.now();
  const startedAt = new Date(now()).toISOString();
  const errors: string[] = [];
  const m15: Record<string, ProbeSeries> = {};
  const pages = new Map<string, { raw: RawBar[]; bars: RBar[] }>();
  const errText = (e: unknown) => {
    if (e instanceof StopRequested) throw e;
    return classify(e).message;
  };

  // (a) 15-minute depth.
  for (const p of PROBE_M15) {
    const s: ProbeSeries = { wire: p.wire, kind: p.kind, count: 0, first: null, last: null, older: null, more: null };
    m15[p.symbol] = s;
    let raw: RawBar[];
    try {
      raw = await runner.request(p.wire, '15m', { interval: '15', unit: 'Minute', barsback: String(PAGE_15) });
    } catch (e) {
      s.error = errText(e);
      errors.push(`${p.wire} 15m: ${s.error}`);
      continue;
    }
    const bars = parseIntraday(raw, 15, now());
    pages.set(p.symbol, { raw, bars });
    s.count = raw.length;
    s.first = isoOr(bars[0]?.t);
    s.last = isoOr(bars[bars.length - 1]?.t);
    if (sessionKindOf(p.kind) === 'stock') s.hours = hoursOf(bars) ?? undefined;
    if (!bars.length) continue;
    try {
      const older = await runner.request(p.wire, '15m', { interval: '15', unit: 'Minute', barsback: String(PAGE_15), lastdate: tsIso(bars[0].t) });
      s.older = olderPageOf(older, bars[0].t, 15, now());
      s.more = parseIntraday(older, 15, now()).some((b) => b.t < bars[0].t);
    } catch (e) {
      const msg = errText(e);
      const refused = classify(e).kind === 'refused';
      s.older = { count: 0, first: null, last: null, overlap: 0, newestEnd: null, firstStart: new Date(bars[0].t).toISOString(), endEqualsStart: null, gapBars: null, error: msg };
      // A refusal of the older page is an answer (nothing older); a failure isn't.
      s.more = refused ? false : null;
      if (!refused) errors.push(`${p.wire} 15m older page: ${msg}`);
    }
  }

  // (d) The session template, asked before (b) so the native stock bars come the way the job will fetch.
  const noParam = m15.SPY?.hours ?? null;
  const explicit: ProbeResult['sessionTemplate']['explicit'] = { value: 'Default', count: 0, from: null, to: null, regularOnly: null };
  try {
    const raw = await runner.request('SPY', '15m', { interval: '15', unit: 'Minute', barsback: '300', sessiontemplate: 'Default' });
    const h = hoursOf(parseIntraday(raw, 15, now()));
    explicit.count = raw.length;
    explicit.from = h?.from ?? null;
    explicit.to = h?.to ?? null;
    explicit.regularOnly = h?.regularOnly ?? null;
  } catch (e) {
    explicit.error = errText(e);
    errors.push(`SPY 15m sessiontemplate=Default: ${explicit.error}`);
  }
  const found = !!noParam?.regularOnly || explicit.regularOnly === true;
  const value = noParam?.regularOnly ? null : explicit.regularOnly === true ? 'Default' : null;

  // (b) Native 60 / 240 vs the local resampler.
  const native: Record<string, ProbeParity> = {};
  const fixtureDir = opts.fixtureDir === null ? null : path.resolve(opts.fixtureDir);
  const files: string[] = [];
  for (const p of PROBE_NATIVE) {
    const tag = p.wire.replace(/^@/, '');
    let earliestEnd = Infinity;
    for (const iv of [60, 240] as const) {
      const key = `${p.symbol}|${iv}`;
      const out: ProbeParity = { wire: p.wire, interval: iv, count: 0, first: null, last: null, parity: null };
      native[key] = out;
      let raw: RawBar[];
      try {
        const params: Record<string, string> = { interval: String(iv), unit: 'Minute', barsback: String(p.barsback[iv]) };
        if (sessionKindOf(p.kind) === 'stock' && value) params.sessiontemplate = value;
        raw = await runner.request(p.wire, iv === 60 ? '60m' : '240m', params);
      } catch (e) {
        out.error = errText(e);
        errors.push(`${p.wire} ${iv}m: ${out.error}`);
        continue;
      }
      const nb = nativeOf(raw, now());
      out.count = nb.length;
      out.first = isoOr(nb[0]?.end);
      out.last = isoOr(nb[nb.length - 1]?.end);
      if (nb.length) earliestEnd = Math.min(earliestEnd, nb[0].end);
      const m = pages.get(p.symbol);
      if (m && nb.length) {
        const local = resampleIntraday(m.bars, iv, sessionKindOf(p.kind));
        const rep = compareWithNative(local, nb);
        out.parity = {
          native: rep.native, local: rep.local, matched: rep.matched,
          unmatched: rep.unmatched.length, mismatched: rep.mismatched.length,
          examples: [
            ...rep.unmatched.slice(0, 5).map((u) => `no local bar ending ${u.end}`),
            ...rep.mismatched.slice(0, 10).map((x) => `${x.end} ${x.field}: native ${x.native} vs local ${x.local}`),
          ],
        };
      }
      if (fixtureDir) {
        try {
          writeFixture(fixtureDir, `${tag}-${iv}m.native.json`, { wire: p.wire, kind: p.kind, interval: iv, savedAt: new Date(now()).toISOString(), bars: raw }, files);
        } catch (e) {
          errors.push(`fixture ${tag}-${iv}m: ${(e as Error).message}`);
        }
      }
    }
    const m = pages.get(p.symbol);
    if (fixtureDir && m && Number.isFinite(earliestEnd)) {
      // From an 18:00 ET boundary: a whole Globex session follows it, and the next stock session is whole too.
      const from = etWallToUtcMs(etParts(earliestEnd - 3 * 86_400_000).date, '18:00');
      const raw15 = m.raw.filter((r) => Date.parse(String(r.TimeStamp ?? '')) >= from);
      try {
        writeFixture(fixtureDir, `${tag}-15m.json`, { wire: p.wire, kind: p.kind, interval: 15, savedAt: new Date(now()).toISOString(), bars: raw15 }, files);
      } catch (e) {
        errors.push(`fixture ${tag}-15m: ${(e as Error).message}`);
      }
    }
  }

  // (c) 1-minute depth on SPY.
  let m1: ProbeSeries | null = { wire: 'SPY', kind: 'etf', count: 0, first: null, last: null, older: null, more: null };
  try {
    const raw = await runner.request('SPY', '1m', { interval: '1', unit: 'Minute', barsback: String(PAGE) });
    const bars = parseIntraday(raw, 1, now());
    m1.count = raw.length;
    m1.first = isoOr(bars[0]?.t);
    m1.last = isoOr(bars[bars.length - 1]?.t);
    m1.hours = hoursOf(bars, 1) ?? undefined;
    if (bars.length) {
      try {
        const older = await runner.request('SPY', '1m', { interval: '1', unit: 'Minute', barsback: String(PAGE), lastdate: tsIso(bars[0].t) });
        m1.older = olderPageOf(older, bars[0].t, 1, now());
        m1.more = parseIntraday(older, 1, now()).some((b) => b.t < bars[0].t);
      } catch (e) {
        const msg = errText(e);
        m1.older = { count: 0, first: null, last: null, overlap: 0, newestEnd: null, firstStart: new Date(bars[0].t).toISOString(), endEqualsStart: null, gapBars: null, error: msg };
        m1.more = classify(e).kind === 'refused' ? false : null;
      }
    }
  } catch (e) {
    m1 = { ...m1, error: errText(e) };
    errors.push(`SPY 1m: ${m1.error}`);
  }

  const depthOf = (syms: string[]) => {
    const got = syms.map((s) => m15[s]).filter((s) => s && !s.error && s.first);
    if (!got.length) return { oldest: null, exhausted: null };
    const oldest = got.map((s) => s.older?.first ?? s.first!).sort()[0];
    const exhausted = got.every((s) => s.more === false) ? true : got.some((s) => s.more === true) ? false : null;
    return { oldest, exhausted };
  };

  const result: ProbeResult = {
    v: 1,
    startedAt,
    finishedAt: new Date(now()).toISOString(),
    requests: runner.state.requests,
    throttled: runner.state.throttled,
    m15,
    native,
    m1,
    sessionTemplate: { noParam, explicit, found, value },
    depth: { stock: depthOf(DEPTH_STOCKS), future: depthOf(DEPTH_FUTURES) },
    lastdate: lastdateOf(m15, m1),
    fixtures: fixtureDir ? { dir: fixtureDir, files } : null,
    errors,
  };
  if (fixtureDir) {
    try {
      writeFixture(fixtureDir, 'probe-summary.json', result, files);
    } catch (e) {
      errors.push(`fixture probe-summary: ${(e as Error).message}`);
    }
  }
  setMeta(PROBE_META_KEY, result);
  return result;
}
