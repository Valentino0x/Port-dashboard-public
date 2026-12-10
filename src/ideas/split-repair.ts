/**
 * The clean-up after the idea_bars split heal (src/ideas/bars.ts,
 * 2026-11-25), behind scripts/repair-split-hits.ts (the CLI: arguments, the
 * running-backend check, printing). Until the heal, a split TradeStation
 * adjusted after the bars were stored left idea_bars in two price frames
 * (SOXX read 521.94 then 171.29 across its 2026-10-29 3:1 split), and the
 * 10 EMA scanners and JACK's detectors fired on the step.
 *
 * Input: scripts/find-split-steps.ts's JSON, taken BEFORE the heal, giving
 * each symbol and the date its frames diverged. A step is acted on only when
 * a logged heal (idea_bar_heals) confirms it (confirmsStep): the heal and the
 * step are both splits, of the same ratio (within 6%), and the heal's newest
 * differing bar is at most 14 days before the step. A revision a day before a
 * bounce (VISN's −0.05 print on 2025-10-10, steps on 10-14 and 10-20) or a
 * step no heal matches is listed, never acted on.
 *
 * For a confirmed split:
 *  - idea hits on the symbol from the step's session until the heal (ET date
 *    of healed_at; the scan after a heal reads healed bars) are listed, each
 *    re-scanned by today's scanner on the healed bars up to its scan date:
 *    'same' (same direction, entry and confirm entry within 0.5%), 'moved',
 *    'flipped' or 'gone'. Hits are never deleted or rewritten: no stat flag fits
 *    (the direction fix's 'direction corrected' doesn't), so they are listed only.
 *  - armed/open Shadow Book rows armed from a hit that isn't 'same', and
 *    armed/open rows armed before the step (their levels are in the pre-split
 *    price frame), are voided with voidTrades, reason 'split-unadjusted bars'.
 *    Closed/expired rows the step touched are listed; includeClosed voids them.
 *  - JACK's bar-derived jack_events from the step that were created before the
 *    heal, and jack_screen_members rows from the step until the heal, are
 *    purged (src/jack/heal.ts redoes them as the backend heals; this cleans up
 *    whatever was left).
 * A write backs the database up first (VACUUM INTO pre-split-repair-<stamp>.db
 * beside it). Idempotent: voided rows and purged rows are gone next time.
 */
import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import type { HitRow } from '../db/ideas';
import type { ShadowTradeRow } from '../db/shadow-trades';
import { BAR_EVENT_TYPES } from '../jack/events';
import { getSetup } from './setups';
import type { DailyBar } from './types';

export interface SplitStep {
  symbol: string;
  /** The first bar in the new frame: the frames diverged here. */
  date: string;
  prevDate: string;
  prevClose: number;
  close: number;
  /** close ÷ previous close. */
  ratio: number;
  /** 'split' when previous close ÷ close is a split ratio of 2+ (or 1/2−) within 6%, else 'outlier'. */
  kind: 'split' | 'outlier';
  /** The split it looks like ('3:1', '1:10'), or null. */
  split: string | null;
  splitRatio: number | null;
  /** previous close ÷ open: a split shows at the open too. */
  gapRatio: number | null;
  /** Median volume of the 5 bars from the step ÷ the 5 before it. */
  volumeRatio: number | null;
  /** volumeRatio within a factor of 1.6 of previous close ÷ close, as a missed split's share count would be. */
  volumeAgrees: boolean | null;
}

export interface NonPositive { symbol: string; count: number; first: string; last: string; dates: string[] }

export interface StepsFile {
  generatedAt: string;
  db: string;
  from: string | null;
  symbolsScanned: number;
  barsScanned: number;
  thresholds: { splitSlackPct: number; minStepSplit: number; outlierUp: number; outlierDown: number };
  summary: { symbolsWithSteps: number; split: number; outlier: number; nonPositiveSymbols: number };
  steps: SplitStep[];
  nonPositive: NonPositive[];
  bySymbol: Record<string, { steps: string[]; nonPositive: number }>;
}

export const VOID_REASON = 'split-unadjusted bars';
const BARS_FOR_SCAN = 1400; // the nightly scan's window (src/ideas/scanner.ts)
/** A heal confirms a step when its newest differing bar is at most this many days before the step. */
const CONFIRM_DAYS = 14;
/** …and its split ratio is within this of the step's. */
const CONFIRM_RATIO = Math.log(1.06);
/** A re-scanned entry this close to the stored one is the same plan. */
const SAME_ENTRY = 0.005;

type Dir = 'long' | 'short';
export type Verdict = 'same' | 'moved' | 'flipped' | 'gone' | 'undetermined';

export interface HealForRepair { id: number; symbol: string; healed_at: string; source: string; kind: string; ratio: number | null; label: string; last_diff: string | null }

const etDate = (iso: string) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));
const daysApart = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);

/** Pure: does this logged heal confirm this step as the split the heal undid? */
export function confirmsStep(h: HealForRepair, step: SplitStep): boolean {
  return h.kind === 'split' && step.kind === 'split'
    && h.ratio !== null && h.ratio > 0 && step.splitRatio !== null && step.splitRatio > 0
    && Math.abs(Math.log(h.ratio / step.splitRatio)) <= CONFIRM_RATIO
    && !!h.last_diff && h.last_diff < step.date && daysApart(h.last_diff, step.date) <= CONFIRM_DAYS
    && etDate(h.healed_at) >= step.date;
}

function plansOf(statsJson: string): { dir: Dir; entry: number | null; confirm: number | null; hasConfirm: boolean } {
  const parsed = JSON.parse(statsJson) as {
    stats?: Record<string, unknown>; levels?: { entry?: number | null }; levelsConfirm?: { entry?: number | null } | null;
  };
  const stats = parsed.stats ?? {};
  const d = stats['direction'];
  const dir: Dir = d === 'long' || d === 'short' ? d : stats['side'] === 'above' ? 'long' : 'short';
  const e = parsed.levels?.entry;
  const c = parsed.levelsConfirm?.entry;
  return { dir, entry: typeof e === 'number' ? e : null, confirm: typeof c === 'number' ? c : null, hasConfirm: !!parsed.levelsConfirm };
}

const differs = (a: number | null, b: number | null) =>
  (a === null) !== (b === null) || (a !== null && b !== null && Math.abs(a - b) > SAME_ENTRY * Math.abs(a));

export interface StepReport {
  step: SplitStep;
  heal: HealForRepair | null;
  /** Why it isn't confirmed (null when confirmed). */
  unconfirmed: string | null;
  hits: { hit: HitRow; verdict: Verdict | null }[];
  /** End of the window (ET date of the heal; '9999-12-31' when unconfirmed). */
  end: string;
}

export interface RowAction { row: ShadowTradeRow; why: string }

export interface RepairPlan {
  hasHealLog: boolean;
  steps: StepReport[];
  toVoid: RowAction[];
  closed: RowAction[];
  /** Bar-derived jack_events to purge (confirmed splits). */
  events: { id: number; symbol: string; date: string; type: string; title: string }[];
  /** jack_screen_members rows to purge (confirmed splits). */
  members: { screen: string; date: string; symbol: string }[];
  verdicts: Record<Verdict, number>;
}

const hasTable = (db: Database.Database, name: string) =>
  !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);

/** Read-only: what a repair would do. */
export function planSplitRepair(db: Database.Database, steps: SplitStep[]): RepairPlan {
  const hasHealLog = hasTable(db, 'idea_bar_heals');
  const healsOf = (symbol: string): HealForRepair[] => (hasHealLog
    ? db.prepare('SELECT id, symbol, healed_at, source, kind, ratio, label, last_diff FROM idea_bar_heals WHERE symbol = ? ORDER BY healed_at, id').all(symbol) as HealForRepair[]
    : []);
  const barsStmt = db.prepare('SELECT date, open, high, low, close, volume FROM idea_bars WHERE symbol = ? AND date <= ? ORDER BY date DESC LIMIT ?');
  const barsAsOf = (ticker: string, date: string): DailyBar[] | null => {
    const bars = (barsStmt.all(ticker, date, BARS_FOR_SCAN) as DailyBar[]).reverse();
    return bars.length > 0 && bars[bars.length - 1].date === date ? bars : null;
  };
  const hitsStmt = db.prepare('SELECT * FROM idea_hits WHERE ticker = ? AND scan_date >= ? AND scan_date < ? ORDER BY scan_date, id');
  const rowsStmt = db.prepare("SELECT * FROM shadow_trades WHERE ticker = ? AND status != 'void' ORDER BY scan_date, id");
  const hasEvents = hasTable(db, 'jack_events');
  const hasMembers = hasTable(db, 'jack_screen_members');
  const types = BAR_EVENT_TYPES.map(() => '?').join(',');
  const eventsStmt = hasEvents
    ? db.prepare(`SELECT id, symbol, date, type, title FROM jack_events WHERE symbol = ? AND date >= ? AND type IN (${types}) AND datetime(created_at) < datetime(?) ORDER BY date, id`)
    : null;
  const membersStmt = hasMembers
    ? db.prepare('SELECT screen, date, symbol FROM jack_screen_members WHERE symbol = ? AND date >= ? AND date < ? ORDER BY date, screen')
    : null;

  const verdictOf = (hit: HitRow): Verdict => {
    const setup = getSetup(hit.setup_key);
    const bars = barsAsOf(hit.ticker, hit.scan_date);
    if (!setup || !bars) return 'undetermined';
    const fresh = bars.length >= setup.minBars ? setup.scan(hit.ticker, bars) : null;
    if (!fresh) return 'gone';
    const was = plansOf(hit.stats_json);
    const d = fresh.stats['direction'];
    const now: Dir = d === 'long' || d === 'short' ? d : was.dir;
    if (now !== was.dir) return 'flipped';
    if (differs(was.entry, fresh.levels.entry)) return 'moved';
    // A -confirm Shadow Book row trades the confirm plan: it has to match too.
    const freshConfirm = fresh.levelsConfirm ? (typeof fresh.levelsConfirm.entry === 'number' ? fresh.levelsConfirm.entry : null) : null;
    if (was.hasConfirm !== !!fresh.levelsConfirm || differs(was.confirm, freshConfirm)) return 'moved';
    return 'same';
  };

  const plan: RepairPlan = { hasHealLog, steps: [], toVoid: [], closed: [], events: [], members: [], verdicts: { same: 0, moved: 0, flipped: 0, gone: 0, undetermined: 0 } };
  const toVoid = new Map<number, RowAction>();
  const closed = new Map<number, RowAction>();
  const events = new Map<number, RepairPlan['events'][number]>();
  const members = new Map<string, RepairPlan['members'][number]>();

  const bySymbol = new Map<string, SplitStep[]>();
  for (const s of steps) (bySymbol.get(s.symbol) ?? bySymbol.set(s.symbol, []).get(s.symbol)!).push(s);
  for (const [symbol, list] of [...bySymbol.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    list.sort((a, b) => a.date.localeCompare(b.date));
    const heals = healsOf(symbol);
    const rows = rowsStmt.all(symbol) as ShadowTradeRow[];
    const seenHits = new Set<number>();
    for (const step of list) {
      const heal = heals.find((h) => confirmsStep(h, step)) ?? null;
      const end = heal ? etDate(heal.healed_at) : '9999-12-31';
      const hits = (hitsStmt.all(symbol, step.date, end) as HitRow[]).filter((h) => !seenHits.has(h.id));
      hits.forEach((h) => seenHits.add(h.id));
      if (!heal) {
        const why = step.kind !== 'split' ? 'not a split-sized step'
          : !heals.length ? 'no heal logged for this symbol'
          : `no split heal of ${step.split} just before it (${heals.map((h) => `${h.label} ${h.last_diff ?? ''}`.trim()).join(', ')})`;
        plan.steps.push({ step, heal: null, unconfirmed: why, hits: hits.map((hit) => ({ hit, verdict: null })), end });
        continue;
      }
      const verdicts = new Map<number, Verdict>();
      for (const h of hits) {
        const v = verdictOf(h);
        verdicts.set(h.id, v);
        plan.verdicts[v]++;
      }
      plan.steps.push({ step, heal, unconfirmed: null, hits: hits.map((hit) => ({ hit, verdict: verdicts.get(hit.id)! })), end });
      const hitById = new Map(hits.map((h) => [h.id, h]));
      const hitFor = (r: ShadowTradeRow): HitRow | undefined =>
        (r.hit_id !== null ? hitById.get(r.hit_id) : undefined) ??
        hits.find((h) => h.scan_date === r.scan_date && r.setup_key.startsWith(h.setup_key));
      for (const r of rows) {
        const live = r.status === 'armed' || r.status === 'open';
        if (r.scan_date < step.date) {
          // Armed before the split: its levels are in the old price frame.
          const finishedAfter = (r.exited_at ?? r.updated_at ?? '').slice(0, 10) >= step.date;
          if (live) toVoid.set(r.id, { row: r, why: `armed ${r.scan_date}, before the ${step.split} split: pre-split levels` });
          else if (finishedAfter) closed.set(r.id, { row: r, why: `armed ${r.scan_date}, ${r.status} after the ${step.split} split` });
          continue;
        }
        if (r.scan_date >= end) continue;
        const h = hitFor(r);
        const v = h ? verdicts.get(h.id)! : 'undetermined';
        if (v === 'same' || v === 'undetermined') continue;
        const why = `armed ${r.scan_date} from hit #${h!.id} (${h!.scan_date}), ${v} on healed bars`;
        (live ? toVoid : closed).set(r.id, { row: r, why });
      }
      for (const e of (eventsStmt?.all(symbol, step.date, ...BAR_EVENT_TYPES, heal.healed_at) ?? []) as RepairPlan['events']) events.set(e.id, e);
      for (const m of (membersStmt?.all(symbol, step.date, end) ?? []) as RepairPlan['members']) members.set(`${m.screen}|${m.date}|${m.symbol}`, m);
    }
  }
  plan.toVoid = [...toVoid.values()];
  plan.closed = [...closed.values()].filter((c) => !toVoid.has(c.row.id));
  plan.events = [...events.values()];
  plan.members = [...members.values()];
  return plan;
}

/** Copy the database beside itself before a write (VACUUM INTO: consistent while others read). */
export function backupDatabase(dbPath: string, now = new Date()): string {
  const stamp = now.toISOString().slice(0, 19).replace(/[:T]/g, '-');
  let backup = path.join(path.dirname(dbPath), `pre-split-repair-${stamp}.db`);
  for (let n = 2; fs.existsSync(backup); n++) backup = path.join(path.dirname(dbPath), `pre-split-repair-${stamp}-${n}.db`);
  const raw = new Database(dbPath, { fileMustExist: true });
  try { raw.prepare('VACUUM INTO ?').run(backup); } finally { raw.close(); }
  return backup;
}

export interface RepairResult { plan: RepairPlan; backup: string | null; voided: number; eventsDeleted: number; membersDeleted: number; refused: string[] }

/**
 * The whole run. Dry by default (its own read-only handle). With `write`:
 * `writers()` must come back empty (the CLI checks for a running backend or
 * scan; a test passes none), then the backup, then the plan on getDb() (which
 * must be `dbPath`) and the writes.
 */
export async function runSplitRepair(opts: {
  dbPath: string;
  steps: SplitStep[];
  write?: boolean;
  includeClosed?: boolean;
  writers?: () => Promise<string[]> | string[];
}): Promise<RepairResult> {
  const dbPath = path.resolve(opts.dbPath);
  if (!opts.write) {
    const db = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      return { plan: planSplitRepair(db, opts.steps), backup: null, voided: 0, eventsDeleted: 0, membersDeleted: 0, refused: [] };
    } finally {
      db.close();
    }
  }
  const refused = opts.writers ? await opts.writers() : [];
  if (refused.length) {
    const db = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      return { plan: planSplitRepair(db, opts.steps), backup: null, voided: 0, eventsDeleted: 0, membersDeleted: 0, refused };
    } finally {
      db.close();
    }
  }
  if (!fs.existsSync(dbPath)) throw new Error(`no database at ${dbPath}`);
  const backup = backupDatabase(dbPath);
  const { getDb } = await import('../db/schema');
  const db = getDb();
  if (path.resolve(db.name) !== dbPath) throw new Error(`getDb() is ${db.name}, not ${dbPath}: set DB_PATH`);
  const plan = planSplitRepair(db, opts.steps);
  const { voidTrades } = await import('../db/shadow-trades');
  const ids = [...plan.toVoid, ...(opts.includeClosed ? plan.closed : [])].map((x) => x.row.id);
  const voided = voidTrades(ids, VOID_REASON);
  let eventsDeleted = 0;
  let membersDeleted = 0;
  const delEvent = db.prepare('DELETE FROM jack_events WHERE id = ?');
  const delMember = db.prepare('DELETE FROM jack_screen_members WHERE screen = ? AND date = ? AND symbol = ?');
  db.transaction(() => {
    for (const e of plan.events) eventsDeleted += delEvent.run(e.id).changes;
    for (const m of plan.members) membersDeleted += delMember.run(m.screen, m.date, m.symbol).changes;
  })();
  return { plan, backup, voided, eventsDeleted, membersDeleted, refused: [] };
}
