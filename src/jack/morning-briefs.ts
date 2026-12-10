/**
 * Morning briefs: before the open (8:15 AM ET, trading days; a later start
 * catches up until 3 PM), JACK writes AI briefs for the names that matter
 * this morning, so they're waiting instead of needing a click (on-demand
 * briefs went nearly unused). Picks from the latest session's digest: up to
 * MAX_HELD held names with events (best score first), then the top non-held
 * names, MAX_TOTAL in all. A name whose last brief has nothing new since
 * (skipCheck) is passed over. Every brief goes through runBrief, so the
 * daily / monthly AI caps apply — the run stops at the first cap. At ~$0.04
 * a brief that is ~$0.20 a day.
 *
 * Briefs are stored like any other (jack_briefs, trigger 'morning'), shown
 * in the AI brief panel's "This morning" strip, written together to
 * memos/jack-briefs/<date>/morning.md, and announced by alert kind
 * 'morning-briefs'.
 */
import fs from 'fs';
import path from 'path';
import { emitAlert } from '../alerts/engine';
import { getDb } from '../db/schema';
import { isTradingDay } from '../util/market-hours';
import { BRIEF_DIR, BriefError, BriefRecord, runBrief, skipCheck } from './brief';
import { eventDigest } from './digest';
import { etClock } from './quotes';

export const MAX_HELD = 2;
export const MAX_TOTAL = 5;
/** Run at / catch up from this ET minute, until CATCH_UP_UNTIL. */
export const RUN_AT_MIN = 8 * 60 + 15;
const CATCH_UP_UNTIL = 15 * 60;

export interface MorningPick { symbol: string; held: boolean; score: number }

/** Held names with events first (up to maxHeld), then the top non-held, `max` in all. Pure. */
export function pickMorning(
  digest: { positions: { symbol: string; score: number }[]; top: { symbol: string; score: number }[] },
  skip: (symbol: string) => boolean,
  opts: { maxHeld?: number; max?: number } = {},
): MorningPick[] {
  const maxHeld = opts.maxHeld ?? MAX_HELD;
  const max = opts.max ?? MAX_TOTAL;
  const out: MorningPick[] = [];
  for (const r of digest.positions) {
    if (out.length >= maxHeld) break;
    if (!skip(r.symbol)) out.push({ symbol: r.symbol, held: true, score: r.score });
  }
  for (const r of digest.top) {
    if (out.length >= max) break;
    if (!out.some((p) => p.symbol === r.symbol) && !skip(r.symbol)) out.push({ symbol: r.symbol, held: false, score: r.score });
  }
  return out;
}

export interface MorningEntry {
  id: number;
  symbol: string;
  createdAt: string;
  verdict: string | null;
  score: number | null;
  headline: string | null;
}

/** Morning briefs written on an ET date, in the order they ran. */
export function morningBriefs(date = etClock().ymd): MorningEntry[] {
  const rows = getDb().prepare(`
    SELECT id, symbol, created_at AS createdAt, verdict, score, brief_json FROM jack_briefs
    WHERE trigger = 'morning' AND created_at >= ? AND created_at < ? ORDER BY id
  `).all(`${date}T00:00:00`, `${date}T23:59:59.999Z`) as (MorningEntry & { brief_json: string | null })[];
  // created_at is UTC; an ET morning is the same UTC date (8 AM ET = 12–13 UTC).
  return rows.map(({ brief_json, ...r }) => {
    let headline: string | null = null;
    try { headline = brief_json ? (JSON.parse(brief_json) as { headline?: string }).headline ?? null : null; } catch { /* bad row */ }
    return { ...r, headline };
  });
}

let running = false;

export interface MorningRun { date: string; done: BriefRecord[]; skipped: string[]; stopped: string | null }

export async function runMorningBriefs(trigger: string): Promise<MorningRun> {
  const date = etClock().ymd;
  if (running) return { date, done: [], skipped: [], stopped: 'already running' };
  running = true;
  const done: BriefRecord[] = [];
  const skipped: string[] = [];
  let stopped: string | null = null;
  try {
    const digest = await eventDigest({ limit: 20 });
    const picks = pickMorning(digest, (s) => {
      const k = skipCheck(s);
      if (k.wouldSkip) skipped.push(s);
      return k.wouldSkip;
    });
    for (const p of picks) {
      try {
        done.push(await runBrief(p.symbol, 'morning'));
      } catch (err) {
        if (err instanceof BriefError && /cap/i.test(err.message)) { stopped = err.message; break; }
        console.warn(`[jack] morning brief ${p.symbol} failed:`, String(err));
      }
    }
    if (done.length) {
      writeMorningFile(date, done);
      emitAlert({
        kind: 'morning-briefs',
        severity: 'info',
        dedupeKey: `morning-briefs:${date}`,
        title: `Morning briefs: ${done.map((b) => `${b.symbol} ${(b.verdict ?? '').toUpperCase()} ${b.score ?? ''}`.trim()).join(' · ')}`,
        body: `${done.length} brief${done.length === 1 ? '' : 's'} from the ${digest.date ?? 'latest'} session, in JACK → AI brief ("This morning").${stopped ? ` Stopped early: ${stopped}.` : ''}`,
      });
    }
    console.log(`[jack] morning briefs (${trigger}): ${done.map((b) => b.symbol).join(', ') || 'none'}${skipped.length ? `; nothing new for ${skipped.join(', ')}` : ''}${stopped ? `; stopped: ${stopped}` : ''}`);
  } catch (err) {
    stopped = String(err);
    console.warn('[jack] morning briefs failed:', stopped);
  } finally {
    running = false;
  }
  return { date, done, skipped, stopped };
}

function writeMorningFile(date: string, briefs: BriefRecord[]): void {
  try {
    const dir = path.join(BRIEF_DIR, date);
    fs.mkdirSync(dir, { recursive: true });
    const parts = [`# Morning briefs — ${date}`, ''];
    for (const r of briefs) {
      const b = r.brief;
      parts.push(`## ${r.symbol} — ${(b?.verdict ?? '').toUpperCase()} ${b?.score ?? ''}/5`, '', `**${b?.headline ?? ''}**`, '');
      if (b?.cause) parts.push(`*Cause:* ${b.cause}`, '');
      if (b?.next_check) parts.push(`*Next check:* ${b.next_check}`, '');
    }
    fs.writeFileSync(path.join(dir, 'morning.md'), parts.join('\n'), 'utf8');
  } catch (err) {
    console.warn('[jack] morning.md write failed:', String(err));
  }
}

/** Due now: a trading day, inside the window, and nothing written yet today. */
export function morningDue(now = new Date()): boolean {
  const { ymd, minutes } = etClock(now);
  return isTradingDay(ymd) && minutes >= RUN_AT_MIN && minutes < CATCH_UP_UNTIL && morningBriefs(ymd).length === 0;
}
