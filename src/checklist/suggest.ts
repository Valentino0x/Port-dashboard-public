/**
 * Stocks in Play (Playbook Phase 3, contract §5.3–§5.4): the auto columns a
 * read writes on each row (`sipAuto`: last, gap, RVOL, levels) and the
 * morning's suggestions (`suggestRows`: the Daily Five, Idea Engine hits,
 * earnings, flow, gaps, the watchlist). From Phase 4 (C16) the evening's
 * candidate list (src/playbook/candidates.ts, through `storedSuggestions`)
 * holds the Daily Five and the idea hits, and the morning reads the list
 * first, then only what is live; with no list it reads as Phase 3 did.
 * Both read existing functions only,
 * through the sources' data seam (sources.ts sourceDeps) plus their own
 * (setSuggestDeps), and never throw. The gap of a suggestion and of its row
 * is one computation (readings.ts sipGap) on one quote (pinsOf), against
 * idea_bars' prior close.
 * Research only: nothing here places, changes or cancels an order.
 */
import { getList } from '../daily-five/db';
import { choosePlan, orderType } from '../daily-five/select';
import type { DailyFiveRecord } from '../daily-five/types';
import { hitsForDate, parseHitPlans, type HitRow } from '../db/ideas';
import { getDb } from '../db/schema';
import { bookStats, type ShadowStatsRow } from '../db/shadow-trades';
import type { DailyBar } from '../ideas/types';
import { intradayLevels } from '../jack/chart';
import { recentFlowLines, type FlowLine } from '../jack/flow';
import { futureSpec, futuresSessionDate } from '../jack/futures';
import { getQuote, refreshQuotes, sessionPhase } from '../jack/quotes';
import type { LiveQuote, ScreenerRow } from '../jack/types';
import { BENCHMARKS } from '../jack/universe';
import { scalePx, toDailyBars } from '../playbook/bars';
import type { CandidateList } from '../playbook/run-types';
import { candidatesFor } from '../playbook/runs';
import { etWallToUtcIso } from '../util/et-wall';
import { prevTradingDay } from '../util/market-hours';
import {
  etHm, mmdd, overnightRange, pct, preMarket, priorBarOf, px, signed, sipGap, usdCompact,
} from './readings';
import { errText, memoOf, sourceDeps, type Memo } from './sources';
import type { CatalystKind, SipAuto, SipAutoReader, SipDirection, SipLevelsAuto, SipSource, SipSuggestion, SourceContext, SuggestReader } from './types';

// ── The data seam (besides sources.ts's) ──

export interface SuggestDeps {
  refreshQuotes(symbols: string[]): Promise<number>;
  getQuote(symbol: string): LiveQuote | null;
  /** getList (src/daily-five/db.ts:52). */
  dailyFive(date: string): DailyFiveRecord | null;
  /** hitsForDate of the newest scan date before the session, best score first. */
  hitsBefore(session: string): HitRow[];
  bookStats(): ShadowStatsRow[];
  /** jack_earnings rows reporting into the session: today before the open or untimed, last night after the close. */
  earningsInto(session: string, prev: string): { symbol: string; date: string; time: 'bmo' | 'amc' | null }[];
  flowLines(since: string): FlowLine[];
  /** The evening's candidate list for the session (candidatesFor, src/playbook/runs.ts); null when none was computed. */
  candidates(forDate: string): CandidateList | null;
  /**
   * The end of `budgetMs` kept for the steps after the pre-market universe
   * quote refresh (earnings, flow, gaps, the watchlist): they wait for the
   * refresh, which starts with the read, until `budgetMs − universeReserveMs`
   * from the read's start; it carries on in the background after.
   */
  universeReserveMs: number;
  /** After this long no further source is read, so what was found beats the read's 25 s cap (sessions.ts). */
  budgetMs: number;
}

export const DEFAULT_SUGGEST_DEPS: SuggestDeps = {
  universeReserveMs: 3_000,
  budgetMs: 20_000,
  refreshQuotes: (symbols) => refreshQuotes(symbols),
  getQuote: (symbol) => getQuote(symbol),
  dailyFive: (date) => getList(date),
  hitsBefore: (session) => {
    const d = getDb().prepare('SELECT MAX(scan_date) FROM idea_hits WHERE scan_date < ?').pluck().get(session) as string | null;
    return d ? hitsForDate(d) : [];
  },
  bookStats: () => bookStats(),
  earningsInto: (session, prev) => getDb().prepare(`
    SELECT symbol, date, time FROM jack_earnings
    WHERE (date = ? AND (time = 'bmo' OR time IS NULL)) OR (date = ? AND time = 'amc')
    ORDER BY symbol`).all(session, prev) as { symbol: string; date: string; time: 'bmo' | 'amc' | null }[],
  flowLines: (since) => recentFlowLines({ since, limit: 500 }),
  candidates: (forDate) => candidatesFor(forDate),
};

let x: SuggestDeps = DEFAULT_SUGGEST_DEPS;
/** The pre-market universe quote refresh runs at most this often. */
const UNIVERSE_REFRESH_MS = 10 * 60_000;

/** One pre-market universe quote refresh: the names it asks for, in its order, whether it has finished, and why it failed. */
interface UniverseRun { at: number; symbols: string[]; done: Promise<void>; finished: boolean; error: string | null }
/** The refresh running or last made: a read within 10 minutes of it joins it instead of starting another. */
let universeRun: UniverseRun | null = null;

/** Tests: replace some of the data calls (null restores them); also forgets the last universe refresh. */
export function setSuggestDeps(partial: Partial<SuggestDeps> | null): void {
  x = partial ? { ...DEFAULT_SUGGEST_DEPS, ...partial } : DEFAULT_SUGGEST_DEPS;
  universeRun = null;
}

/** What a read's suggestions left out or cut short, by read (its context). */
const readNotes = new WeakMap<SourceContext, string[]>();
function notesOf(ctx: SourceContext): string[] {
  let n = readNotes.get(ctx);
  if (!n) readNotes.set(ctx, (n = []));
  return n;
}
/** The notes suggestRows left for this read (a cut-short quote refresh, sources not read in time); the read records them with its errors. */
export function suggestNotes(ctx: SourceContext): string[] {
  return [...(readNotes.get(ctx) ?? [])];
}

/** The Daily Five's dollar-volume floor (src/daily-five/select.ts): $20M a day. */
const MIN_DOLLAR_VOL = 20e6;
const PER_SOURCE = 8;
const MAX_SUGGESTIONS = 25;
/**
 * The sources a read caps at PER_SOURCE (the Idea hits, earnings, flow, gaps: Phase 3 contract §5.4), and so
 * the session's untriaged rows of each, across reads. The Daily Five (≤ 5 picks) and last night's candidates
 * (≤ 18, Phase 4) are bounded by their lists; the watchlist only by the 25 in all.
 */
const SOURCE_CAP: Readonly<Partial<Record<SipSource, number>>> = { idea: PER_SOURCE, earnings: PER_SOURCE, flow: PER_SOURCE, gap: PER_SOURCE };
/** At most this many level reads (1-minute bars) per sipAuto call, one at a time. */
const MAX_LEVEL_READS = 15;
/** sipAuto fetches a stock's quote again only when the stored one is older than this. */
const QUOTE_FRESH_MS = 30_000;

// ── One quote per cited gap per read ──

/**
 * The quote behind each gap a suggestion's reason cites, per read. A read
 * passes one context to suggestRows and then to sipAuto (sessions.ts), so a
 * suggestion's "Gap +4.2% pre-market" and its row's gap_pct come from the same
 * quote even when a fetch in between (the universe refresh finishing in the
 * background, JACK's poller, the watchlist step) moved it, and a second
 * source citing the same ticker reads the same number. Only cited tickers are
 * held: every other row's quote is fetched fresh as before.
 */
const readQuotes = new WeakMap<SourceContext, Map<string, LiveQuote>>();
function pinsOf(ctx: SourceContext): Map<string, LiveQuote> {
  let m = readQuotes.get(ctx);
  if (!m) readQuotes.set(ctx, (m = new Map()));
  return m;
}
/** A suggestion whose reason cites a gap → the quote it was read from (pinned when the suggestion is kept). */
const citedQuote = new WeakMap<SipSuggestion, LiveQuote>();
function cite(s: SipSuggestion, quote: LiveQuote | null): SipSuggestion {
  if (quote) citedQuote.set(s, quote);
  return s;
}

// ── Auto columns (sipAuto) ──

async function equityLevels(ticker: string, prior: DailyBar | null, ctx: SourceContext): Promise<SipLevelsAuto> {
  const d = sourceDeps();
  const notes: string[] = [];
  let pmh: number | null = null, pml: number | null = null;
  let basis = prior ? `prior session ${prior.date}` : 'no prior session bar';
  try {
    const res = await d.sessionMinutes(ticker, ctx.sessionDate, ctx.now);
    if (res.note) notes.push(res.note);
    const today = toDailyBars(res.bars, { intraday: true, scale: res.scale });
    const lv = intradayLevels(today, d.getBars(ticker, 5), { intervalMin: 1, extended: true, prevSession: prevTradingDay });
    pmh = lv?.pmHigh ?? null;
    pml = lv?.pmLow ?? null;
    if (pmh == null) notes.push('no pre-market bars yet');
    else {
      const lastPm = today.filter((b) => b.date.slice(11, 16) < '09:30').pop();
      if (lastPm) basis += ` · pre-market 04:00–${lastPm.date.slice(11, 16)} ET`;
    }
  } catch (err) {
    notes.push(`pre-market bars failed: ${errText(err)}`);
  }
  if (!prior) notes.push('no stored daily bar before the session');
  return { pdh: prior?.high ?? null, pdl: prior?.low ?? null, pdc: prior?.close ?? null, pmh, pml, basis, asOf: ctx.now.toISOString(), notes };
}

async function futuresLevels(root: string, ctx: SourceContext): Promise<SipLevelsAuto> {
  const d = sourceDeps();
  const notes: string[] = [];
  // Futures daily bars live in idea_bars under the root (settled from 5:15 PM ET).
  const prior = priorBarOf(d.getBars(root, 5), ctx.sessionDate);
  let pmh: number | null = null, pml: number | null = null;
  let basis = prior ? `prior session ${prior.date} (settle)` : 'no prior session bar';
  const session = futuresSessionDate(ctx.now);
  if (session === ctx.sessionDate) {
    try {
      const res = await d.sessionMinutes(root, session, ctx.now);
      if (res.note) notes.push(res.note);
      const range = overnightRange(res.bars.map((b) => ({ ...b, h: scalePx(b.h, res.scale), l: scalePx(b.l, res.scale) })), session);
      if (range) { pmh = range.high; pml = range.low; basis += ` · overnight from ${etHm(range.from)} ET`; } else notes.push('no overnight bars yet');
    } catch (err) {
      notes.push(`overnight bars failed: ${errText(err)}`);
    }
  } else notes.push("the session's overnight hasn't started");
  if (!prior) notes.push('no stored daily bar before the session');
  return { pdh: prior?.high ?? null, pdl: prior?.low ?? null, pdc: prior?.close ?? null, pmh, pml, basis, asOf: ctx.now.toISOString(), notes };
}

/** One entry per ticker it could read (a quote, or levels). Never throws. */
export const sipAuto: SipAutoReader = async (rows, ctx) => {
  const out = new Map<string, SipAuto>();
  try {
    const d = sourceDeps();
    const at = ctx.now.toISOString();
    const want = new Map<string, boolean>();
    for (const r of rows) {
      const t = r.ticker.trim().toUpperCase();
      want.set(t, (want.get(t) ?? false) || r.levels);
    }
    const tickers = [...want.keys()];
    const equities = tickers.filter((t) => !t.startsWith('/'));
    const futures = tickers.filter((t) => t.startsWith('/'));
    const authed = d.tsAuthed();
    const pins = pinsOf(ctx);
    // A quote this read's suggestions used, or one fetched in the last 30 s (the universe refresh), isn't fetched again.
    const quoteOf = (t: string): LiveQuote | null => pins.get(t) ?? x.getQuote(t);
    const fetch = equities.filter((t) => {
      if (pins.has(t)) return false;
      const q = x.getQuote(t);
      return !q || Date.now() - q.fetchedAt >= QUOTE_FRESH_MS;
    });
    if (fetch.length && authed) {
      try { await x.refreshQuotes(fetch.slice(0, 100)); } catch (err) { console.warn('[checklist] Stocks in Play quotes failed:', errText(err)); }
    }
    const tracked = new Set(d.trackedSymbols());
    const trackedEq = equities.filter((t) => tracked.has(t));
    const rowsOf = trackedEq.length ? new Map(d.buildRows(trackedEq).rows.map((r) => [r.symbol, r])) : new Map();
    const fq = futures.length && authed ? await d.futuresQuotes().catch(() => null) : null;
    let levelReads = 0;
    for (const t of tickers) {
      try {
        const levelsWanted = want.get(t)! && levelReads < MAX_LEVEL_READS;
        if (t.startsWith('/')) {
          const spec = futureSpec(t);
          const q = spec ? fq?.get(spec.symbol) ?? null : null;
          let levels: SipLevelsAuto | null = null;
          if (levelsWanted && spec) { levelReads++; levels = await futuresLevels(spec.symbol, ctx); }
          if (!q && !levels) continue;
          const g = sipGap({ quote: q, priorBar: null, sessionDate: ctx.sessionDate, now: ctx.now, future: true });
          out.set(t, { last: q?.last ?? null, gap_pct: g.gap_pct, rvol: null, note: g.note, levels, at });
          continue;
        }
        const q = quoteOf(t);
        const prior = priorBarOf(d.getBars(t, 5), ctx.sessionDate);
        let levels: SipLevelsAuto | null = null;
        if (levelsWanted) { levelReads++; levels = await equityLevels(t, prior, ctx); }
        const row = rowsOf.get(t);
        if (!q && !levels && !row) continue;
        const g = sipGap({ quote: q, priorBar: prior, sessionDate: ctx.sessionDate, now: ctx.now, future: false });
        const rvolNote = !tracked.has(t) ? 'RVOL: not in the tracked universe'
          : row?.rvol == null ? 'RVOL: not enough history' : row.live ? 'RVOL: so far today' : 'RVOL: prior session';
        out.set(t, {
          last: q && q.last > 0 ? q.last : null,
          gap_pct: g.gap_pct,
          rvol: tracked.has(t) ? row?.rvol ?? null : null,
          note: `${g.note} · ${rvolNote}`,
          levels,
          at,
        });
      } catch (err) {
        console.warn(`[checklist] Stocks in Play ${t} failed:`, errText(err));
      }
    }
  } catch (err) {
    console.warn('[checklist] Stocks in Play auto columns failed:', errText(err));
  }
  return out;
};

// ── Suggestions (suggestRows) ──

const suggestion = (ticker: string, source: SipSource, reason: string, o: {
  direction?: SipDirection | null; catalyst?: string | null; catalyst_kind?: CatalystKind | null; entry_plan?: string | null; stop?: number | null; targets?: number[];
} = {}): SipSuggestion => ({
  ticker: ticker.toUpperCase(), source, reason,
  direction: o.direction ?? null, catalyst: o.catalyst ?? null, catalyst_kind: o.catalyst_kind ?? null,
  entry_plan: o.entry_plan ?? null, stop: o.stop ?? null, targets: o.targets ?? [],
});

/** The Daily Five built the evening before for this session, when it can be read (not skipped, for this session); null otherwise. */
function dailyFiveFor(ctx: SourceContext): DailyFiveRecord | null {
  const rec = x.dailyFive(prevTradingDay(ctx.sessionDate));
  return rec && rec.status !== 'skipped' && rec.facts.forDate === ctx.sessionDate ? rec : null;
}

/**
 * Last night's candidates (Phase 4, C16), in list order, as 'candidate'
 * rows: a setup-screen candidate keeps its setup. The Daily Five is checked
 * as it stands now: a candidate only the Daily Five named is left out when
 * the owner skipped or rebuilt the list after the evening run and it no
 * longer names it. The idea hits come from the evening's scan, so they
 * don't change overnight and aren't re-read.
 */
function fromCandidates(ctx: SourceContext, list: CandidateList): SipSuggestion[] {
  let picks: Set<string> | null = null;
  const picked = (t: string): boolean => {
    picks ??= new Set((dailyFiveFor(ctx)?.facts.picks ?? []).map((p) => p.symbol.toUpperCase()));
    return picks.has(t.toUpperCase());
  };
  const out: SipSuggestion[] = [];
  for (const c of list.candidates) {
    if (c.origins.length === 1 && c.origins[0] === 'daily_five' && !picked(c.ticker)) continue;
    out.push({
      ...suggestion(c.ticker, 'candidate', `Last night: ${c.reason}`, {
        direction: c.direction, catalyst: c.catalyst, catalyst_kind: c.catalyst_kind, entry_plan: c.entry_plan, stop: c.stop, targets: c.targets,
      }),
      setup_id: c.setup_id,
    });
  }
  return out;
}

/** The tickers whose flow last night's list counted (every line of theirs before its computed_at): the morning's flow doesn't count those lines again. */
const flowCounted = (list: CandidateList): Set<string> =>
  new Set(list.candidates.filter((c) => c.origins.includes('flow')).map((c) => c.ticker.toUpperCase()));

/** The Daily Five built the evening before for this session (facts.forDate). */
function fromDailyFive(ctx: SourceContext): SipSuggestion[] {
  const rec = dailyFiveFor(ctx);
  if (!rec) return [];
  return rec.facts.picks.map((p) => {
    const st = p.setup;
    const what = `Daily Five #${p.rank}: ${p.label}`;
    // Old 'mover' picks have no plan.
    return suggestion(p.symbol, 'daily_five', what, {
      direction: st?.direction ?? null, catalyst: what, catalyst_kind: 'technical',
      entry_plan: st ? `${orderType(st.direction, st.planKind)} ${px(st.plan.entry)}` : null,
      stop: st?.plan.stop ?? null, targets: st ? [st.plan.target] : [],
    });
  });
}

const numStat = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);

/**
 * Idea Engine hits from the last scan before the session, in the Daily Five's
 * order of skips (src/daily-five/select.ts:177-182), with the Daily Five's
 * plan: the band-edge limit, else the confirmation stop entry, the first that
 * can still be worked from the close before the session (choosePlan). A hit
 * whose plans have all been overtaken (a buy limit price already went
 * through, a close through the stop) is skipped, as the Daily Five skips it;
 * one that has no plan at all is suggested without one.
 */
async function fromIdeas(ctx: SourceContext, m: Memo): Promise<SipSuggestion[]> {
  const hits = [...x.hitsBefore(ctx.sessionDate)].sort((a, b) => b.score - a.score || a.ticker.localeCompare(b.ticker));
  if (!hits.length) return [];
  const built = await m.universe();
  const byRow = new Map(built.rows.map((r) => [r.symbol, r]));
  const book = new Map(x.bookStats().filter((r) => r.setup_key).map((r) => [r.setup_key!, r]));
  const seen = new Set<string>();
  const out: SipSuggestion[] = [];
  for (const h of hits) {
    if (out.length >= PER_SOURCE) break;
    if (h.setup_key.includes('watch')) continue; // mid-streak floats: context, not setups
    let plans: ReturnType<typeof parseHitPlans>;
    try { plans = parseHitPlans(h.stats_json); } catch { continue; }
    if (plans.stats['direction ambiguous']) continue;
    const direction = plans.stats['direction'];
    if (direction !== 'long' && direction !== 'short') continue;
    const row = byRow.get(h.ticker);
    const vol = row?.dollarVol;
    if (vol == null || vol < MIN_DOLLAR_VOL) continue;
    if (seen.has(h.ticker)) continue;
    // The close the plan has to be worked from: the stored bar before the session, else the scan's own close.
    const close = priorBarOf(built.bars.get(h.ticker) ?? [], ctx.sessionDate)?.close ?? numStat(plans.stats['close']);
    const adrPct = numStat(plans.stats['ADR %']) ?? numStat(row?.adrPct);
    const any = choosePlan(h.setup_key, direction, plans.levels, plans.levelsConfirm, null);
    const plan = any.problem === null && close != null
      ? choosePlan(h.setup_key, direction, plans.levels, plans.levelsConfirm, { close, adrPct })
      : any;
    if (any.problem === null && plan.problem !== null) continue;
    seen.add(h.ticker);
    const rec = book.get(h.setup_key);
    const record = rec && rec.avg_r != null && rec.trades > 0 ? ` · Shadow Book avg R ${signed(rec.avg_r, 2)} over ${rec.trades} trades` : '';
    out.push(suggestion(h.ticker, 'idea', `${h.setup_name}, score ${h.score.toFixed(1)}${record}`, {
      direction, catalyst: `Idea Engine: ${h.setup_name}`, catalyst_kind: 'technical',
      entry_plan: plan.problem === null ? `${orderType(direction, plan.planKind)} ${px(plan.plan.entry)}` : null,
      stop: plan.problem === null ? plan.plan.stop : null,
      targets: plan.problem === null ? [plan.plan.target] : [],
    }));
  }
  return out;
}

const gapWords = (ctx: SourceContext) => (preMarket(ctx.now, ctx.sessionDate) ? 'pre-market' : 'at the open');

/**
 * A stored quote's gap against the universe rows' prior close (the SIP
 * column's rule), and the quote it was read from: a gap this read already
 * cited for the ticker is read from that same quote (pinsOf).
 */
function gapOf(symbol: string, bars: DailyBar[], ctx: SourceContext): { gap: number | null; quote: LiveQuote | null } {
  const quote = pinsOf(ctx).get(symbol) ?? x.getQuote(symbol);
  return { gap: sipGap({ quote, priorBar: priorBarOf(bars, ctx.sessionDate), sessionDate: ctx.sessionDate, now: ctx.now, future: false }).gap_pct, quote };
}

/** Tracked names reporting into the session: before the open or untimed today, after the close last night. */
async function fromEarnings(ctx: SourceContext, m: Memo): Promise<SipSuggestion[]> {
  const s = ctx.sessionDate;
  const prev = prevTradingDay(s);
  const rows = x.earningsInto(s, prev);
  if (!rows.length) return [];
  const built = await m.universe();
  const byRow = new Map(built.rows.map((r) => [r.symbol, r]));
  const cands = rows
    .filter((r) => (byRow.get(r.symbol)?.dollarVol ?? 0) >= MIN_DOLLAR_VOL)
    .map((r) => {
      const g = gapOf(r.symbol, built.bars.get(r.symbol) ?? [], ctx);
      return { ...r, gap: g.gap, quote: g.quote, dv: byRow.get(r.symbol)!.dollarVol ?? 0 };
    });
  // By |gap| when quotes are fresh, else by dollar volume.
  cands.sort((a, b) => (a.gap == null ? 1 : 0) - (b.gap == null ? 1 : 0) || Math.abs(b.gap ?? 0) - Math.abs(a.gap ?? 0) || b.dv - a.dv);
  return cands.slice(0, PER_SOURCE).map((c) => {
    const when = c.date === s ? (c.time === 'bmo' ? `${mmdd(s)} before the open` : `${mmdd(s)}, time not supplied`) : `${mmdd(c.date)} after the close`;
    const catalyst = `Earnings: ${when}`;
    if (c.gap == null) return suggestion(c.symbol, 'earnings', catalyst, { catalyst, catalyst_kind: 'earnings' });
    return cite(suggestion(c.symbol, 'earnings', `${catalyst} · gap ${pct(c.gap)} ${gapWords(ctx)}`, { catalyst, catalyst_kind: 'earnings' }), c.quote);
  });
}

/**
 * Which flow lines a read takes. `since` defaults to the prior session's
 * 16:00 ET (PLAN's window). The evening's candidate list reads up to `until`,
 * its own computed_at. The morning reads Phase 3's whole window, so its names
 * are Phase 3's (a flow name the list's cap left out still comes in), but
 * through `counted` a ticker the list counted flow for says only its lines
 * since the list, and nothing when there are none: no line counts twice.
 */
interface FlowWindow {
  since?: string;
  until?: string;
  counted?: { before: string; tickers: ReadonlySet<string> };
}

interface FlowSum { n: number; net: number; handles: Set<string> }

/** Flow posted in the window, hedges left out: the top tickers by net premium over every line, each told by its lines not yet counted. */
function fromFlow(ctx: SourceContext, w: FlowWindow = {}): SipSuggestion[] {
  const since = w.since ?? etWallToUtcIso(prevTradingDay(ctx.sessionDate), '16:00');
  const until = w.until != null ? Date.parse(w.until) : null;
  const before = w.counted ? Date.parse(w.counted.before) : null;
  const by = new Map<string, { all: FlowSum; fresh: FlowSum }>();
  const tally = (g: FlowSum, l: FlowLine) => {
    g.n++;
    g.net += (l.direction === 'bullish' ? 1 : -1) * (l.premium ?? 0);
    g.handles.add(`@${l.handle.replace(/^@/, '')}`);
  };
  for (const l of x.flowLines(since)) {
    if (l.hedge) continue;
    const t = l.ticker.toUpperCase();
    const posted = Date.parse(l.postedAt);
    if (until != null && posted >= until) continue;
    const g = by.get(t) ?? by.set(t, { all: { n: 0, net: 0, handles: new Set() }, fresh: { n: 0, net: 0, handles: new Set() } }).get(t)!;
    tally(g.all, l);
    if (!(before != null && posted < before && w.counted!.tickers.has(t))) tally(g.fresh, l);
  }
  return [...by.entries()]
    .sort((a, b) => Math.abs(b[1].all.net) - Math.abs(a[1].all.net) || b[1].all.n - a[1].all.n || a[0].localeCompare(b[0]))
    .slice(0, PER_SOURCE)
    .filter(([, s]) => s.fresh.n > 0)
    .map(([t, { fresh: g }]) => {
      const lean = g.net > 0 ? 'bullish' : g.net < 0 ? 'bearish' : 'mixed';
      const catalyst = `Flow: ${g.n} line${g.n === 1 ? '' : 's'}, net ${usdCompact(g.net, true)} ${lean} (${[...g.handles].sort().join(', ')})`;
      return suggestion(t, 'flow', catalyst, { direction: g.net > 0 ? 'long' : g.net < 0 ? 'short' : null, catalyst, catalyst_kind: 'flow' });
    });
}

/**
 * Gap movers: the tracked stocks (not the benchmarks or ETFs, $20M+ a day)
 * whose stored quote is 3%+ off idea_bars' prior close, by sipGap; never
 * liveMovers' gapPct, which divides by TradeStation's unverified pre-market
 * PreviousClose.
 */
async function fromGaps(ctx: SourceContext, m: Memo): Promise<SipSuggestion[]> {
  const built = await m.universe();
  const moves: { symbol: string; gap: number; quote: LiveQuote | null }[] = [];
  for (const r of built.rows) {
    if (!gapCandidate(r)) continue;
    if (!x.getQuote(r.symbol)) continue;
    const { gap, quote } = gapOf(r.symbol, built.bars.get(r.symbol) ?? [], ctx);
    if (gap != null && Math.abs(gap) >= 3) moves.push({ symbol: r.symbol, gap, quote });
  }
  moves.sort((a, b) => Math.abs(b.gap) - Math.abs(a.gap) || a.symbol.localeCompare(b.symbol));
  return moves.slice(0, PER_SOURCE).map((g) => {
    const catalyst = `Gap ${pct(g.gap)} ${gapWords(ctx)}`;
    return cite(suggestion(g.symbol, 'gap', catalyst, { catalyst, catalyst_kind: 'volume' }), g.quote);
  });
}

/** Watchlist names gapping 1%+ or that traded 1.5× their usual volume the prior session. */
async function fromWatchlist(ctx: SourceContext): Promise<SipSuggestion[]> {
  const d = sourceDeps();
  const list = d.watchlist();
  if (!list.length) return [];
  if (d.tsAuthed()) await x.refreshQuotes(list.slice(0, 100)).catch(() => 0);
  const tracked = new Set(d.trackedSymbols());
  const rows = new Map(d.buildRows(list.filter((t) => tracked.has(t))).rows.map((r) => [r.symbol, r]));
  const out: SipSuggestion[] = [];
  for (const t of list) {
    const { gap, quote } = gapOf(t, d.getBars(t, 5), ctx);
    const row = rows.get(t);
    const rvol = row && !row.live ? row.rvol : null;
    const parts: string[] = [];
    const citesGap = gap != null && Math.abs(gap) >= 1;
    if (citesGap) parts.push(`gap ${pct(gap)} ${gapWords(ctx)}`);
    if (rvol != null && rvol >= 1.5) parts.push(`RVOL ${rvol.toFixed(1)}× prior session`);
    if (!parts.length) continue;
    const catalyst = `Watchlist: ${parts.join(' · ')}`;
    const s = suggestion(t, 'watchlist', catalyst, { catalyst, catalyst_kind: 'volume' });
    out.push(citesGap ? cite(s, quote) : s);
  }
  return out;
}

/** A tracked stock the gap suggestions can name: not a benchmark or an ETF, $20M+ a day (the movers' own filters). */
const gapCandidate = (r: ScreenerRow): boolean =>
  !BENCHMARKS.includes(r.symbol) && r.kind !== 'etf' && (r.dollarVol ?? 0) >= MIN_DOLLAR_VOL;

/**
 * The universe quote refresh's names, in the order it asks for them: those
 * reporting into the session first, then by dollar volume. Only names a gap
 * or earnings suggestion can use ($20M+ a day). TradeStation answers 100 names
 * a request, 400 ms apart, so a refresh the budget cuts short leaves out the
 * smallest names, never the end of the alphabet (trackedSymbols is sorted).
 */
export function universeQuoteOrder(rows: ScreenerRow[], reporting: ReadonlySet<string>): string[] {
  return rows
    .filter((r) => gapCandidate(r) || (reporting.has(r.symbol) && (r.dollarVol ?? 0) >= MIN_DOLLAR_VOL))
    .sort((a, b) => Number(reporting.has(b.symbol)) - Number(reporting.has(a.symbol))
      || (b.dollarVol ?? 0) - (a.dollarVol ?? 0) || a.symbol.localeCompare(b.symbol))
    .map((r) => r.symbol);
}

/**
 * Pre-market, the quotes the gap and earnings suggestions read (about 19–21
 * TradeStation requests), at most once per 10 minutes: a read in that time
 * joins the refresh running, or the last one. Started at the top of
 * suggestRows, alongside the Daily Five and idea steps; null when there is
 * nothing to refresh (not pre-market, or TradeStation not signed in).
 */
function refreshUniverse(ctx: SourceContext, m: Memo): UniverseRun | null {
  const d = sourceDeps();
  if (sessionPhase(ctx.now) !== 'pre' || !d.tsAuthed()) return null;
  if (universeRun && Date.now() - universeRun.at < UNIVERSE_REFRESH_MS) return universeRun;
  const run: UniverseRun = { at: Date.now(), symbols: [], done: Promise.resolve(), finished: false, error: null };
  universeRun = run;
  run.done = (async () => {
    try {
      const built = await m.universe();
      const s = ctx.sessionDate;
      const reporting = new Set(x.earningsInto(s, prevTradingDay(s)).map((r) => r.symbol.toUpperCase()));
      run.symbols = universeQuoteOrder(built.rows, reporting);
      await x.refreshQuotes(run.symbols);
    } catch (err) {
      run.error = errText(err);
    } finally {
      run.finished = true;
    }
  })();
  return run;
}

/**
 * Before the first step that reads the universe quotes: wait for the refresh
 * until `until`, then say how many of its names have a quote fetched by it
 * (or since). A refresh still running, or one that left many names without a
 * quote, is noted for the read's record; the gap and earnings steps use what
 * has landed.
 */
async function awaitUniverse(run: UniverseRun, until: number, ctx: SourceContext): Promise<void> {
  if (!run.finished) await within(run.done, until - Date.now());
  const total = run.symbols.length;
  const have = run.symbols.filter((sym) => (x.getQuote(sym)?.fetchedAt ?? -1) >= run.at).length;
  const counts = `${have.toLocaleString('en-US')} of ${total.toLocaleString('en-US')} names`;
  let note: string | null = null;
  if (!run.finished) {
    note = `universe quotes still loading after ${secs(Date.now() - run.at)}: the gap and earnings suggestions read ${counts} (the rest finish in the background)`;
  } else if (run.error) {
    note = `universe quotes failed (${run.error}): the gap and earnings suggestions read ${counts}`;
  } else if (have < total * 0.9) {
    note = `universe quotes: only ${counts} came back from TradeStation`;
  }
  if (note) {
    console.warn(`[checklist] ${note}`);
    notesOf(ctx).push(note);
  } else console.log(`[checklist] universe quotes: ${counts} in hand for the gap and earnings suggestions`);
}

const OUT_OF_TIME = Symbol('out of time');

/** `p`, or OUT_OF_TIME after `ms`; the work behind `p` carries on, and its later answer is ignored. */
async function within<T>(p: Promise<T>, ms: number): Promise<T | typeof OUT_OF_TIME> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<typeof OUT_OF_TIME>((resolve) => { timer = setTimeout(() => resolve(OUT_OF_TIME), Math.max(0, ms)); });
  try {
    return await Promise.race([p, late]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const secs = (ms: number) => `${Math.round(ms / 100) / 10} s`;

/**
 * Suggestions for tickers not in `existing`, in priority order (the first
 * source names the row, later ones add to its reason), at most 25. Weekly →
 * []. The read keeps suggestions only when they arrive within its 25 s cap,
 * so the sources stop being read after `budgetMs` and what was found is
 * returned. The pre-market universe quote refresh (about 20 TradeStation
 * requests) starts first, alongside the Daily Five and idea steps; the steps
 * that read its quotes wait for it until `budgetMs − universeReserveMs`, then
 * use the quotes that have landed while it finishes in the background. What
 * was cut short is in suggestNotes(ctx).
 *
 * The caps hold across the session's reads, over its rows still 'suggested'
 * (`pending`, by source): a refresh adds at most 25 less those, and a source
 * capped at 8 (SOURCE_CAP) names a new row only while its untriaged rows and
 * this read's are under 8. A ticker a full source would have named can still
 * come in from a later source with room. Accepting or dismissing a
 * suggestion makes room for the next read's.
 */
export const suggestRows: SuggestReader = async (ctx, existing, pending = {}) => {
  if (ctx.kind !== 'daily') return [];
  const waiting = (src: SipSource): number => {
    const n = Number(pending[src]);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  const room = Math.max(0, MAX_SUGGESTIONS - (Object.keys(pending) as SipSource[]).reduce((s, k) => s + waiting(k), 0));
  if (room === 0) {
    notesOf(ctx).push(`${MAX_SUGGESTIONS} suggestions still untriaged: none added until some are accepted or dismissed`);
    return [];
  }
  const deadline = Date.now() + x.budgetMs;
  const taken = new Set(existing.map((t) => t.trim().toUpperCase()));
  const out = new Map<string, SipSuggestion>();
  const m = memoOf(ctx);
  const pins = pinsOf(ctx);
  // Needs neither the Daily Five nor the idea hits: under way while they are read.
  const universe = refreshUniverse(ctx, m);
  let waited = false;
  const named = new Map<SipSource, number>();
  const full = (src: SipSource): boolean => {
    const cap = SOURCE_CAP[src];
    return cap != null && waiting(src) + (named.get(src) ?? 0) >= cap;
  };
  const add = (list: SipSuggestion[]) => {
    for (const s of list) {
      if (taken.has(s.ticker)) continue;
      const cur = out.get(s.ticker);
      if (!cur) {
        // Its source's untriaged rows fill its cap: no new row from it (a later source with room may name the ticker).
        if (full(s.source)) continue;
        out.set(s.ticker, s);
        named.set(s.source, (named.get(s.source) ?? 0) + 1);
      } else if (!cur.reason.includes(s.reason)) cur.reason = `${cur.reason}; ${s.reason}`;
      // A gap this reason cites: later sources and the row's gap_pct (sipAuto) read the same quote.
      const q = citedQuote.get(s);
      if (q && !pins.has(s.ticker)) pins.set(s.ticker, q);
    }
  };
  let list: CandidateList | null = null;
  try {
    list = x.candidates(ctx.sessionDate);
  } catch (err) {
    console.warn('[checklist] candidate list unreadable:', errText(err));
  }
  // [name, reads the universe quotes, step]. Last night's list (Phase 4) holds the Daily Five and the idea hits: the
  // Daily Five is checked as it stands now (a pick the list lacks comes in as its own row), and flow reads Phase 3's
  // window less the lines the list counted (its flow names' lines before it), so a flow name its cap left out still comes in.
  const steps: [string, boolean, () => SipSuggestion[] | Promise<SipSuggestion[]>][] = list ? [
    ['candidates', false, () => fromCandidates(ctx, list!)],
    ['daily five', false, () => fromDailyFive(ctx)],
    ['earnings', true, () => fromEarnings(ctx, m)],
    ['flow', false, () => fromFlow(ctx, { counted: { before: list!.computed_at, tickers: flowCounted(list!) } })],
    ['gap', true, () => fromGaps(ctx, m)],
    ['watchlist', false, () => fromWatchlist(ctx)],
  ] : [
    ['daily five', false, () => fromDailyFive(ctx)],
    ['idea', false, () => fromIdeas(ctx, m)],
    ['earnings', true, () => fromEarnings(ctx, m)],
    ['flow', false, () => fromFlow(ctx)],
    ['gap', true, () => fromGaps(ctx, m)],
    ['watchlist', false, () => fromWatchlist(ctx)],
  ];
  if (!list) console.log(`[checklist] no candidate list for ${ctx.sessionDate}: the Daily Five and Idea hits read directly`);
  for (let i = 0; i < steps.length; i++) {
    const [name, readsQuotes, step] = steps[i];
    if (readsQuotes && universe && !waited) {
      waited = true;
      await awaitUniverse(universe, deadline - x.universeReserveMs, ctx);
    }
    const left = deadline - Date.now();
    const got = left > 0 ? await within((async () => step())(), left).catch((err: unknown) => {
      console.warn(`[checklist] ${name} suggestions failed:`, errText(err));
      return [] as SipSuggestion[];
    }) : OUT_OF_TIME;
    if (got !== OUT_OF_TIME) { add(got); continue; }
    const note = `suggestions out of time after ${secs(x.budgetMs)}: ${steps.slice(i).map((s) => s[0]).join(', ')} not read`;
    console.warn(`[checklist] ${note}`);
    notesOf(ctx).push(note);
    break;
  }
  return [...out.values()].slice(0, room);
};

/**
 * The stored sources the evening's candidate list reads (Phase 4, C16,
 * src/playbook/candidates.ts): the Daily Five for the session, the Idea
 * hits of the scan before it, the names reporting into it (tonight after the
 * close, or the session's morning / untimed: by dollar volume, since no gap
 * exists yet) and flow from `flowSince` up to `flowUntil` (the list's
 * computed_at, where the morning's flow takes over), in that order. No budget
 * and no quote refresh: every source reads stored data. A source that fails
 * is skipped; what each found nothing in, or failed in, is in suggestNotes(ctx).
 */
export async function storedSuggestions(ctx: SourceContext, flowSince: string, flowUntil?: string): Promise<SipSuggestion[]> {
  const m = memoOf(ctx);
  const notes = notesOf(ctx);
  const day = prevTradingDay(ctx.sessionDate);
  const out: SipSuggestion[] = [];
  const steps: [string, () => SipSuggestion[] | Promise<SipSuggestion[]>, () => string][] = [
    ['Daily Five', () => fromDailyFive(ctx), () => {
      const rec = x.dailyFive(day);
      if (!rec) return `no Daily Five for ${day}`;
      if (rec.status === 'skipped') return `the ${day} Daily Five was skipped${rec.skipReason ? ` (${rec.skipReason})` : ''}`;
      return rec.facts.forDate !== ctx.sessionDate ? `the ${day} Daily Five is for ${rec.facts.forDate}` : `the ${day} Daily Five has no picks`;
    }],
    ['Idea hits', () => fromIdeas(ctx, m), () => `Idea hits: none usable for ${ctx.sessionDate}`],
    ['earnings', () => fromEarnings(ctx, m), () => `earnings: none reporting into ${ctx.sessionDate} at $20M+ a day`],
    ['flow', () => fromFlow(ctx, { since: flowSince, until: flowUntil }), () => `flow since ${etHm(flowSince)} ET: none`],
  ];
  for (const [name, step, none] of steps) {
    try {
      const got = await step();
      if (!got.length) notes.push(none());
      out.push(...got);
    } catch (err) {
      console.warn(`[checklist] ${name} (stored) failed:`, errText(err));
      notes.push(`${name} failed: ${errText(err)}`);
    }
  }
  return out;
}
