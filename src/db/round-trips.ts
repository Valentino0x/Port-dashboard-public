/**
 * Round trips + trade journal.
 *
 * closed_trades is lot-level (one row per opening-lot/closing-fill pair), so
 * a single swing that was scaled in and out shows as many rows. This module
 * merges lots for the same (account, symbol) whose open/close windows overlap
 * into one round trip, attaches the trader's journal (setup, grade, note,
 * tags, initial risk) and computes expectancy by setup on real money — the
 * counterpart of the Shadow Book's per-setup table, and the number that
 * should gate any move from shadow to live.
 *
 * From Playbook Phase 4 (A1) the setup and grade come from the Playbook's
 * reviews (playbook/rollup.ts, through the trades in each trip); a journal
 * row's own setup or grade, from before, still wins (tripSetupOf).
 */
// Phase 4 (A1): round-trips → playbook/rollup → trades-data → trades → (discipline/ledger, db/trip-context) → round-trips is an import cycle; none of these modules may call an import at load time.
import { getDb } from './schema';
import { takenHits } from './ideas';
import { playbookTripLabels, type TripPlaybook } from '../playbook/rollup';

/** A flow line from the tweet feed, by post id + line (stable across a reparse). */
export interface FlowRef {
  tweetId: string;
  lineNo: number;
}

export interface TradeJournal {
  tripKey: string;
  setup: string | null;
  grade: 'A' | 'B' | 'C' | 'D' | null;
  note: string | null;
  tags: string[];
  riskUsd: number | null;
  ideaHitId: number | null;
  /** The flow line this trade was taken on, if the trader linked one (tweet feed Phase 7). */
  flowRef: FlowRef | null;
  updatedAt: string;
}

/** The linked flow line as the journal shows it. */
export interface FlowLink extends FlowRef {
  handle: string;
  url: string;
  ticker: string;
  strike: number;
  right: 'C' | 'P';
  side: 'buyer' | 'seller';
  direction: 'bullish' | 'bearish';
  premiumUsd: number | null;
  expiryDate: string | null;
  postedAt: string;
}

export interface RoundTrip {
  key: string;
  accountId: string;
  accountTag: string;
  broker: string;
  symbol: string;
  underlying: string;
  description: string | null;
  assetType: string;
  openDate: string;
  closeDate: string;
  daysHeld: number;
  lots: number;
  quantity: number;
  proceeds: number;
  costBasis: number;
  pnl: number;
  pnlPct: number;
  rMultiple: number | null;
  journal: TradeJournal | null;
  /** Setup inherited from a position plan, a taken idea or the chart at entry (not yet saved to the journal). */
  suggestedSetup: string | null;
  suggestedFrom: 'plan' | 'idea' | 'chart' | null;
  /** Phase 4 (A1): the Playbook review's setup across this trip's Playbook trades: the one name every reviewed trade that names a setup agrees on; null when none names one, or they differ (playbookMixed). */
  playbookSetup: string | null;
  /** The same for the process grade. */
  playbookGrade: 'A' | 'B' | 'C' | null;
  /** Reviewed Playbook trades in this trip name different setups or grades. */
  playbookMixed: boolean;
  /** The Playbook trades whose lots sit in this trip, earliest opened first; [] when none does or the trade book couldn't be read. */
  playbookKeys: string[];
  /** The scan hit this trip came from: explicit (journal.ideaHitId) or inferred from a "took this" mark. */
  ideaHit: { id: number; setupName: string; setupKey: string; scanDate: string } | null;
  /** The tweet-feed flow line the journal links this trip to. */
  flow: FlowLink | null;
  /** From the lots' recorded direction; 'mixed' if both; null for lots synced before it was recorded. */
  side: 'long' | 'short' | 'mixed' | null;
  /** Earliest opening fill and latest closing fill (ISO), when recorded. */
  entryTime: string | null;
  exitTime: string | null;
}

export interface LotRow {
  trade_id: string; account_id: string; account_tag: string; broker: string; symbol: string;
  description: string | null; asset_type: string; quantity: number; open_date: string | null;
  close_date: string; proceeds: number; cost_basis: number; realized_pnl: number;
  open_time?: string | null; close_time?: string | null; side?: string | null;
}

interface JournalRow {
  trip_key: string; setup: string | null; grade: string | null; note: string | null; tags: string | null;
  risk_usd: number | null; idea_hit_id: number | null; flow_tweet_id: string | null; flow_line_no: number | null; updated_at: string;
}

const toJournal = (r: JournalRow): TradeJournal => ({
  tripKey: r.trip_key, setup: r.setup, grade: (r.grade as TradeJournal['grade']) ?? null, note: r.note,
  tags: r.tags ? (JSON.parse(r.tags) as string[]) : [], riskUsd: r.risk_usd, ideaHitId: r.idea_hit_id,
  flowRef: r.flow_tweet_id && r.flow_line_no != null ? { tweetId: r.flow_tweet_id, lineNo: r.flow_line_no } : null,
  updatedAt: r.updated_at,
});

const flowKey = (f: FlowRef) => `${f.tweetId}|${f.lineNo}`;

/** The flow lines behind a set of refs, joined to the post and its source. */
export function flowLinksFor(refs: FlowRef[]): Map<string, FlowLink> {
  const out = new Map<string, FlowLink>();
  const ids = [...new Set(refs.map((r) => r.tweetId))];
  if (!ids.length) return out;
  const wanted = new Set(refs.map(flowKey));
  const rows = getDb().prepare(`
    SELECT f.tweet_id, f.line_no, f.ticker, f.strike, f.right, f.side, f.direction, f.premium_usd, f.expiry_date, f.posted_at, t.url, s.handle
    FROM flow_alerts f JOIN tweets t ON t.id = f.tweet_id JOIN feed_sources s ON s.id = f.source_id
    WHERE f.tweet_id IN (${ids.map(() => '?').join(',')})
  `).all(...ids) as { tweet_id: string; line_no: number; ticker: string; strike: number; right: 'C' | 'P'; side: 'buyer' | 'seller'; direction: 'bullish' | 'bearish'; premium_usd: number | null; expiry_date: string | null; posted_at: string; url: string; handle: string }[];
  for (const r of rows) {
    const key = `${r.tweet_id}|${r.line_no}`;
    if (!wanted.has(key)) continue;
    out.set(key, {
      tweetId: r.tweet_id, lineNo: r.line_no, handle: r.handle, url: r.url, ticker: r.ticker, strike: r.strike, right: r.right,
      side: r.side, direction: r.direction, premiumUsd: r.premium_usd, expiryDate: r.expiry_date, postedAt: r.posted_at,
    });
  }
  return out;
}

function underlyingOf(symbol: string, assetType: string): string {
  if (assetType === 'option') return symbol.split(' ')[0];
  if (assetType === 'future') return symbol.replace(/^\//, '').replace(/[FGHJKMNQUVXZ]\d{1,2}$/, '');
  return symbol;
}

const dayOf = (s: string) => s.slice(0, 10);
const daysBetween = (a: string, b: string) => Math.max(0, Math.round((Date.parse(dayOf(b)) - Date.parse(dayOf(a))) / 86_400_000));

/**
 * The lot groups behind round trips: lots for the same (account, symbol)
 * whose open/close windows overlap. Lots with no open date are treated as
 * single-lot trips.
 */
export function groupLots(lots: LotRow[]): LotRow[][] {
  const groups = new Map<string, LotRow[]>();
  for (const l of lots) {
    const k = `${l.account_id}|${l.symbol}`;
    (groups.get(k) ?? groups.set(k, []).get(k)!).push(l);
  }

  const out: LotRow[][] = [];
  for (const [, rows] of groups) {
    rows.sort((a, b) => (a.open_date ?? a.close_date).localeCompare(b.open_date ?? b.close_date) || a.close_date.localeCompare(b.close_date));
    let cur: LotRow[] = [];
    let curMaxClose = '';
    for (const r of rows) {
      const open = dayOf(r.open_date ?? r.close_date);
      if (cur.length > 0 && open <= curMaxClose) {
        cur.push(r);
        if (dayOf(r.close_date) > curMaxClose) curMaxClose = dayOf(r.close_date);
      } else {
        if (cur.length) out.push(cur);
        cur = [r];
        curMaxClose = dayOf(r.close_date);
      }
    }
    if (cur.length) out.push(cur);
  }
  return out;
}

const openDateOf = (lots: LotRow[]) =>
  dayOf(lots.reduce((m, r) => ((r.open_date ?? r.close_date) < m ? (r.open_date ?? r.close_date) : m), lots[0].open_date ?? lots[0].close_date));

/** The journal key of a lot group: account|symbol|openDate, stable across the sync's rebuild. */
export const tripKeyOf = (lots: LotRow[]) => `${lots[0].account_id}|${lots[0].symbol}|${openDateOf(lots)}`;

/** A trip's setup and grade as every reader takes them (A1): the journal's when set, else the Playbook review's. The Playbook field is optional so narrower trip shapes (jack/review.ts summarize's Pick, its tests' literals) pass as they are. */
export const tripSetupOf = (t: { journal: RoundTrip['journal']; playbookSetup?: string | null }): string | null => t.journal?.setup ?? t.playbookSetup ?? null;
export const tripGradeOf = (t: { journal: RoundTrip['journal']; playbookGrade?: RoundTrip['playbookGrade'] }): string | null => t.journal?.grade ?? t.playbookGrade ?? null;

/** Merge lots into round trips. */
export function buildRoundTrips(lots: LotRow[]): RoundTrip[] {
  const trips = groupLots(lots).map((cur): RoundTrip => {
    const first = cur[0];
    const openDate = openDateOf(cur);
    const closeDate = dayOf(cur.reduce((m, r) => (r.close_date > m ? r.close_date : m), first.close_date));
    const pnl = cur.reduce((s, r) => s + r.realized_pnl, 0);
    const cost = cur.reduce((s, r) => s + Math.abs(r.cost_basis), 0);
    const sides = new Set(cur.map((r) => r.side).filter((s): s is string => s === 'long' || s === 'short'));
    const opens = cur.map((r) => r.open_time).filter((t): t is string => !!t).sort();
    const closes = cur.map((r) => r.close_time).filter((t): t is string => !!t).sort();
    return {
      key: tripKeyOf(cur),
      accountId: first.account_id, accountTag: first.account_tag, broker: first.broker,
      symbol: first.symbol, underlying: underlyingOf(first.symbol, first.asset_type), description: first.description,
      assetType: first.asset_type, openDate, closeDate, daysHeld: daysBetween(openDate, closeDate),
      lots: cur.length, quantity: cur.reduce((s, r) => s + Math.abs(r.quantity), 0),
      proceeds: cur.reduce((s, r) => s + r.proceeds, 0), costBasis: cost, pnl,
      pnlPct: cost > 0 ? (pnl / cost) * 100 : 0, rMultiple: null, journal: null,
      suggestedSetup: null, suggestedFrom: null, ideaHit: null, flow: null,
      playbookSetup: null, playbookGrade: null, playbookMixed: false, playbookKeys: [],
      side: sides.size === 0 ? null : sides.size > 1 ? 'mixed' : (sides.values().next().value as 'long' | 'short'),
      entryTime: opens[0] ?? null,
      exitTime: closes[closes.length - 1] ?? null,
    };
  });
  return trips.sort((a, b) => b.closeDate.localeCompare(a.closeDate) || b.openDate.localeCompare(a.openDate));
}

export interface RoundTripQuery {
  year?: number;
  accountTag?: string;
  assetType?: string;
  symbol?: string;
  untaggedOnly?: boolean;
  setup?: string;
  page?: number;
  pageSize?: number;
}

export function getRoundTrips(q: RoundTripQuery): { trips: RoundTrip[]; total: number; untagged: number } {
  const db = getDb();
  const year = q.year ?? new Date().getFullYear();
  const conds = ['close_date >= ?', 'close_date <= ?'];
  const params: (string | number)[] = [`${year}-01-01`, `${year}-12-31`];
  if (q.accountTag) { conds.push('account_tag = ?'); params.push(q.accountTag); }
  if (q.assetType) { conds.push('asset_type = ?'); params.push(q.assetType); }
  if (q.symbol) { conds.push('(symbol = ? OR symbol LIKE ?)'); params.push(q.symbol.toUpperCase(), `${q.symbol.toUpperCase()} %`); }

  const lots = db.prepare(`SELECT * FROM closed_trades WHERE ${conds.join(' AND ')}`).all(...params) as LotRow[];
  let trips = buildRoundTrips(lots);

  const journals = new Map<string, TradeJournal>();
  for (const r of db.prepare('SELECT * FROM trade_journal').all() as JournalRow[]) journals.set(r.trip_key, toJournal(r));
  const flowLinks = flowLinksFor([...journals.values()].map((j) => j.flowRef).filter((f): f is FlowRef => f !== null));
  const plans = db.prepare('SELECT account_id, symbol, setup, updated_at FROM position_plans WHERE setup IS NOT NULL').all() as
    { account_id: string; symbol: string; setup: string; updated_at: string }[];
  const planSetup = new Map(plans.map((p) => [`${p.account_id}|${p.symbol}`, p]));

  // Taken ideas: a real trip on the hit's ticker opened within a week of the
  // scan is attributed to it (unless the journal already names a hit).
  const takes = takenHits();
  const takesById = new Map(takes.map((h) => [h.id, h]));
  const takesByTicker = new Map<string, typeof takes>();
  for (const h of takes) (takesByTicker.get(h.ticker) ?? takesByTicker.set(h.ticker, []).get(h.ticker)!).push(h);

  // The Playbook's labels by trip key (A1). Without them every trip still answers, with the journal's alone.
  let labels = new Map<string, TripPlaybook>();
  try {
    labels = playbookTripLabels();
  } catch (err) {
    console.warn('[round-trips] Playbook labels unavailable:', String(err));
  }

  for (const t of trips) {
    const j = journals.get(t.key) ?? null;
    t.journal = j;
    const pb = labels.get(t.key);
    if (pb) {
      t.playbookSetup = pb.setup;
      t.playbookGrade = pb.grade;
      t.playbookMixed = pb.mixed;
      t.playbookKeys = [...pb.keys];
    }
    if (j?.riskUsd != null && j.riskUsd > 0) t.rMultiple = t.pnl / j.riskUsd;
    if (j?.flowRef) t.flow = flowLinks.get(flowKey(j.flowRef)) ?? null;
    let hit = j?.ideaHitId != null ? takesById.get(j.ideaHitId) ?? null : null;
    if (!hit) {
      hit = (takesByTicker.get(t.underlying) ?? []).find((h) => h.scan_date <= t.openDate && daysBetween(h.scan_date, t.openDate) <= 7) ?? null;
    }
    if (hit) t.ideaHit = { id: hit.id, setupName: hit.setup_name, setupKey: hit.setup_key, scanDate: hit.scan_date };
    if (!tripSetupOf(t)) {
      const p = planSetup.get(`${t.accountId}|${t.symbol}`);
      if (p && dayOf(p.updated_at) >= t.openDate && dayOf(p.updated_at) <= t.closeDate) { t.suggestedSetup = p.setup; t.suggestedFrom = 'plan'; }
      else if (hit) { t.suggestedSetup = hit.setup_name; t.suggestedFrom = 'idea'; }
    }
  }

  const untagged = trips.filter((t) => !tripSetupOf(t)).length;
  if (q.untaggedOnly) trips = trips.filter((t) => !tripSetupOf(t));
  if (q.setup) trips = trips.filter((t) => tripSetupOf(t) === q.setup);

  const total = trips.length;
  const page = q.page ?? 1;
  const pageSize = q.pageSize ?? 25;
  return { trips: trips.slice((page - 1) * pageSize, page * pageSize), total, untagged };
}

export function upsertJournal(input: {
  tripKey: string; setup?: string | null; grade?: string | null; note?: string | null;
  tags?: string[] | null; riskUsd?: number | null; ideaHitId?: number | null;
  /** The flow line the trade was taken on; null unlinks. The line must exist. */
  flowRef?: FlowRef | null;
}): TradeJournal {
  const db = getDb();
  const existing = db.prepare('SELECT * FROM trade_journal WHERE trip_key = ?').get(input.tripKey) as JournalRow | undefined;
  const pick = <T>(v: T | undefined, cur: T): T => (v === undefined ? cur : v);
  let flowTweetId = existing?.flow_tweet_id ?? null;
  let flowLineNo = existing?.flow_line_no ?? null;
  if (input.flowRef !== undefined) {
    if (input.flowRef === null) {
      flowTweetId = null; flowLineNo = null;
    } else {
      const { tweetId, lineNo } = input.flowRef;
      if (typeof tweetId !== 'string' || !/^\d{1,25}$/.test(tweetId) || !Number.isInteger(lineNo) || lineNo < 0) throw new Error('flowRef must be { tweetId, lineNo }');
      if (!db.prepare('SELECT 1 FROM flow_alerts WHERE tweet_id = ? AND line_no = ?').get(tweetId, lineNo)) throw new Error(`no flow line ${lineNo} on post ${tweetId}`);
      flowTweetId = tweetId; flowLineNo = lineNo;
    }
  }
  const setup = pick(input.setup, existing?.setup ?? null);
  const grade = pick(input.grade, existing?.grade ?? null);
  if (grade != null && !['A', 'B', 'C', 'D'].includes(grade)) throw new Error('grade must be A–D');
  const note = pick(input.note, existing?.note ?? null);
  const tags = input.tags === undefined ? (existing?.tags ?? null) : (input.tags && input.tags.length ? JSON.stringify(input.tags) : null);
  const risk = pick(input.riskUsd, existing?.risk_usd ?? null);
  if (risk != null && (!Number.isFinite(risk) || risk < 0)) throw new Error('riskUsd must be a non-negative number');
  const hit = pick(input.ideaHitId, existing?.idea_hit_id ?? null);
  db.prepare(`
    INSERT INTO trade_journal (trip_key, setup, grade, note, tags, risk_usd, idea_hit_id, flow_tweet_id, flow_line_no, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(trip_key) DO UPDATE SET setup = excluded.setup, grade = excluded.grade, note = excluded.note,
      tags = excluded.tags, risk_usd = excluded.risk_usd, idea_hit_id = excluded.idea_hit_id,
      flow_tweet_id = excluded.flow_tweet_id, flow_line_no = excluded.flow_line_no, updated_at = excluded.updated_at
  `).run(input.tripKey, setup, grade, note, tags, risk, hit, flowTweetId, flowLineNo);
  return toJournal(db.prepare('SELECT * FROM trade_journal WHERE trip_key = ?').get(input.tripKey) as JournalRow);
}

// ── Trades taken on tweet-feed flows ──

export interface FlowTradesSummary {
  n: number;
  pnl: number;
  wins: number;
  winRate: number | null;
  avgR: number | null;
  rCount: number;
  avgPnl: number | null;
}

/** Every round trip the journal links to a flow line (this year and last), newest first, with the real-money tally. */
export function flowTrades(now = new Date()): { trades: RoundTrip[]; summary: FlowTradesSummary } {
  const year = now.getFullYear();
  const trades: RoundTrip[] = [];
  for (const y of [year, year - 1]) {
    for (const t of getRoundTrips({ year: y, pageSize: 100_000 }).trips) if (t.flow) trades.push(t);
  }
  trades.sort((a, b) => b.closeDate.localeCompare(a.closeDate) || b.openDate.localeCompare(a.openDate));
  const rs = trades.map((t) => t.rMultiple).filter((r): r is number => r !== null);
  const wins = trades.filter((t) => t.pnl > 0).length;
  const pnl = trades.reduce((s, t) => s + t.pnl, 0);
  return {
    trades,
    summary: {
      n: trades.length, pnl, wins,
      winRate: trades.length ? wins / trades.length : null,
      avgR: rs.length ? rs.reduce((s, r) => s + r, 0) / rs.length : null,
      rCount: rs.length,
      avgPnl: trades.length ? pnl / trades.length : null,
    },
  };
}

// ── Expectancy by setup / grade (real money) ──

export interface SetupStats {
  key: string;
  n: number;
  wins: number;
  winRate: number;
  pnl: number;
  avgPnl: number;
  avgWin: number;
  avgLoss: number;
  profitFactor: number | null;
  avgR: number | null;
  rCount: number;
  avgDaysHeld: number;
}

export function statsFor(key: string, trips: RoundTrip[]): SetupStats {
  const n = trips.length;
  const wins = trips.filter((t) => t.pnl > 0);
  const losses = trips.filter((t) => t.pnl < 0);
  const gw = wins.reduce((s, t) => s + t.pnl, 0);
  const gl = losses.reduce((s, t) => s + t.pnl, 0);
  const rs = trips.filter((t) => t.rMultiple != null).map((t) => t.rMultiple as number);
  return {
    key, n, wins: wins.length, winRate: n ? (wins.length / n) * 100 : 0,
    pnl: gw + gl, avgPnl: n ? (gw + gl) / n : 0,
    avgWin: wins.length ? gw / wins.length : 0, avgLoss: losses.length ? gl / losses.length : 0,
    profitFactor: gl < 0 ? gw / -gl : (gw > 0 ? null : null),
    avgR: rs.length ? rs.reduce((a, b) => a + b, 0) / rs.length : null, rCount: rs.length,
    avgDaysHeld: n ? trips.reduce((s, t) => s + t.daysHeld, 0) / n : 0,
  };
}

export function getSetupStats(year = new Date().getFullYear()): {
  bySetup: SetupStats[]; byGrade: SetupStats[]; byTag: SetupStats[]; untagged: SetupStats; all: SetupStats; fromIdeas: SetupStats;
} {
  const { trips } = getRoundTrips({ year, page: 1, pageSize: 100_000 });
  // The effective setup and grade (A1): the journal's, else the Playbook review's.
  const bySetupMap = new Map<string, RoundTrip[]>();
  for (const t of trips) {
    const setup = tripSetupOf(t);
    if (setup) (bySetupMap.get(setup) ?? bySetupMap.set(setup, []).get(setup)!).push(t);
  }
  const byGradeMap = new Map<string, RoundTrip[]>();
  for (const t of trips) {
    const grade = tripGradeOf(t);
    if (grade) (byGradeMap.get(grade) ?? byGradeMap.set(grade, []).get(grade)!).push(t);
  }
  const byTagMap = new Map<string, RoundTrip[]>();
  for (const t of trips) for (const tag of t.journal?.tags ?? []) (byTagMap.get(tag) ?? byTagMap.set(tag, []).get(tag)!).push(t);
  return {
    bySetup: [...bySetupMap.entries()].map(([k, v]) => statsFor(k, v)).sort((a, b) => b.pnl - a.pnl),
    byGrade: [...byGradeMap.entries()].map(([k, v]) => statsFor(k, v)).sort((a, b) => a.key.localeCompare(b.key)),
    byTag: [...byTagMap.entries()].map(([k, v]) => statsFor(k, v)).sort((a, b) => b.pnl - a.pnl),
    untagged: statsFor('untagged', trips.filter((t) => !tripSetupOf(t))),
    all: statsFor('all', trips),
    fromIdeas: statsFor('from ideas', trips.filter((t) => t.ideaHit)),
  };
}
