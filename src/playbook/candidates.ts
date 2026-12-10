/**
 * Playbook Phase 4 (C16, D19): tomorrow's candidates for the morning's Stocks
 * in Play, computed once in the evening after the JACK pipeline (the nightly
 * job's evening run) and stored in that run's log (playbook_runs, no table of
 * its own). Sources, in priority order: setup-linked JACK screens
 * (rc_setups.jack_screen, by rank), the Daily Five, the Idea Engine hits,
 * names reporting into the session, and flow from 16:00 ET up to the list's
 * own time (computed_at, where the morning's flow takes over). One candidate
 * per ticker: a later source adds its reason and fills a plan field left
 * empty, never overwrites one. At most 8 per source and 18 in all, so the
 * morning's read (25) keeps room for what is live; the names the caps leave
 * out are noted (the morning reads the Daily Five, earnings and flow again,
 * so those still come in). Every source reads stored
 * data: no TradeStation request, no Claude call. The morning reads the list
 * back (src/checklist/suggest.ts). Research only: nothing here places,
 * changes or cancels an order.
 */
import { storedSuggestions, suggestNotes } from '../checklist/suggest';
import type { SipSuggestion, SourceContext } from '../checklist/types';
import { getDb } from '../db/schema';
import { etWallToUtcIso } from '../util/et-wall';
import { nextTradingDay } from '../util/market-hours';
import { nightlyDeps } from './nightly';
import { CANDIDATE_ORIGINS, type Candidate, type CandidateList, type CandidateOrigin } from './run-types';

/** At most this many new names per source, and in all. */
export const PER_ORIGIN = 8;
export const MAX_CANDIDATES = 18;

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err)).slice(0, 200);

/** Setup-screen candidates: each active setup that links a JACK screen, its members on `session` by rank (8 a setup). */
function fromSetupScreens(session: string, notes: string[]): Candidate[] {
  const db = getDb();
  const setups = db.prepare(`
    SELECT id, name, jack_screen FROM rc_setups
    WHERE active = 1 AND jack_screen IS NOT NULL AND jack_screen <> '' ORDER BY name`).all() as { id: number; name: string; jack_screen: string }[];
  if (!setups.length) { notes.push('no setup links a JACK screen yet'); return []; }
  const screens = new Set(db.prepare('SELECT name FROM jack_screens').pluck().all() as string[]);
  const members = db.prepare(`
    SELECT symbol, rank FROM jack_screen_members WHERE screen = ? AND date = ?
    ORDER BY rank IS NULL, rank, symbol LIMIT ?`);
  const out: Candidate[] = [];
  for (const s of setups) {
    if (!screens.has(s.jack_screen)) { notes.push(`setup "${s.name}" links ${s.jack_screen}, which no longer exists`); continue; }
    const rows = members.all(s.jack_screen, session, PER_ORIGIN) as { symbol: string; rank: number | null }[];
    if (!rows.length) { notes.push(`${s.jack_screen} recorded no members for ${session}`); continue; }
    for (const m of rows) {
      out.push({
        ticker: m.symbol.toUpperCase(), origin: 'setup_screen', origins: ['setup_screen'],
        reason: `Setup "${s.name}": ${m.rank != null ? `#${m.rank} in` : 'in'} ${s.jack_screen}`,
        direction: null, catalyst: null, catalyst_kind: 'technical', entry_plan: null, stop: null, targets: [], setup_id: s.id,
      });
    }
  }
  return out;
}

const ORIGIN_OF: Partial<Record<SipSuggestion['source'], CandidateOrigin>> = {
  daily_five: 'daily_five', idea: 'idea', earnings: 'earnings', flow: 'flow',
};

const asCandidate = (s: SipSuggestion, origin: CandidateOrigin): Candidate => ({
  ticker: s.ticker.toUpperCase(), origin, origins: [origin], reason: s.reason,
  direction: s.direction, catalyst: s.catalyst, catalyst_kind: s.catalyst_kind, entry_plan: s.entry_plan, stop: s.stop,
  targets: [...s.targets], setup_id: null,
});

/**
 * One candidate per ticker, in origin order: a later origin appends its
 * reason and its name and fills a field still empty; a new name counts
 * against its origin's 8 and the list's 18.
 */
export function mergeCandidates(byOrigin: Record<CandidateOrigin, Candidate[]>): Candidate[] {
  const out = new Map<string, Candidate>();
  for (const origin of CANDIDATE_ORIGINS) {
    let added = 0;
    for (const c of byOrigin[origin]) {
      const cur = out.get(c.ticker);
      if (cur) {
        if (!cur.reason.includes(c.reason)) cur.reason = `${cur.reason}; ${c.reason}`;
        if (!cur.origins.includes(origin)) cur.origins.push(origin);
        cur.direction ??= c.direction;
        cur.catalyst ??= c.catalyst;
        cur.catalyst_kind ??= c.catalyst_kind;
        cur.entry_plan ??= c.entry_plan;
        cur.stop ??= c.stop;
        if (!cur.targets.length) cur.targets = [...c.targets];
        cur.setup_id ??= c.setup_id;
        continue;
      }
      if (added >= PER_ORIGIN || out.size >= MAX_CANDIDATES) continue;
      out.set(c.ticker, { ...c, origins: [...c.origins], targets: [...c.targets] });
      added++;
    }
  }
  return [...out.values()];
}

/** Waits while the Daily Five builds (its pipeline hook runs before the nightly's), polling; false when the wait ran out. */
async function waitForDailyFive(): Promise<boolean> {
  const d = nightlyDeps();
  // Counted in poll steps rather than read off the clock, so a test's instant sleep still ends.
  for (let waited = 0; d.dailyFiveBuilding(); waited += d.waits.pollMs) {
    if (waited >= d.waits.dailyFiveMs) return false;
    await d.sleep(d.waits.pollMs);
  }
  return true;
}

/** The candidates for the session after `dataSession`, from what was stored by its close (§4.7). */
export async function computeCandidates(dataSession: string, o: { now: Date }): Promise<CandidateList> {
  const forDate = nextTradingDay(dataSession);
  const notes: string[] = [];
  if (!(await waitForDailyFive())) {
    const ms = nightlyDeps().waits.dailyFiveMs;
    notes.push(`the Daily Five was still building after ${ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${ms / 1000} s`}: read as it stood`);
  }

  const byOrigin = Object.fromEntries(CANDIDATE_ORIGINS.map((k) => [k, [] as Candidate[]])) as Record<CandidateOrigin, Candidate[]>;
  try {
    byOrigin.setup_screen = fromSetupScreens(dataSession, notes);
  } catch (err) {
    notes.push(`setup screens failed: ${errText(err)}`);
  }
  const ctx: SourceContext = { kind: 'daily', sessionDate: forDate, now: o.now, reason: 'refresh' };
  // Flow is read up to the list's own time and the morning's read takes over from it (suggest.ts), so a line
  // posted while the Daily Five built is counted once, in the morning.
  const computedAt = o.now.toISOString();
  try {
    for (const s of await storedSuggestions(ctx, etWallToUtcIso(dataSession, '16:00'), computedAt)) {
      const origin = ORIGIN_OF[s.source];
      if (origin) byOrigin[origin].push(asCandidate(s, origin));
    }
  } catch (err) {
    notes.push(`stored sources failed: ${errText(err)}`);
  }
  notes.push(...suggestNotes(ctx));

  const candidates = mergeCandidates(byOrigin);
  notes.push(...capNotes(byOrigin, candidates));
  const counts = Object.fromEntries(CANDIDATE_ORIGINS.map((k) => [k, candidates.filter((c) => c.origin === k).length])) as Record<CandidateOrigin, number>;
  return { for_date: forDate, data_session: dataSession, computed_at: computedAt, candidates, counts, notes };
}

const ORIGIN_LABEL: Record<CandidateOrigin, string> = {
  setup_screen: 'setup-screen', daily_five: 'Daily Five', idea: 'idea', earnings: 'earnings', flow: 'flow',
};
/** The morning reads these again (suggest.ts): a name the caps leave out here still comes in then. */
const READ_AGAIN = new Set<CandidateOrigin>(['daily_five', 'earnings', 'flow']);

/** One note per source whose names the caps (8 a source, 18 in all) left out, naming them. */
function capNotes(byOrigin: Record<CandidateOrigin, Candidate[]>, kept: Candidate[]): string[] {
  const listed = new Set(kept.map((c) => c.ticker));
  const out: string[] = [];
  for (const origin of CANDIDATE_ORIGINS) {
    const left = [...new Set(byOrigin[origin].map((c) => c.ticker))].filter((t) => !listed.has(t));
    if (!left.length) continue;
    const one = left.length === 1;
    out.push(`cap (${PER_ORIGIN} a source, ${MAX_CANDIDATES} in all): ${left.length} ${ORIGIN_LABEL[origin]} name${one ? '' : 's'} left out `
      + `(${left.join(', ')})${READ_AGAIN.has(origin) ? `: the morning reads ${one ? 'it' : 'them'} again` : ''}`);
  }
  return out;
}
