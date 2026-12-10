/**
 * JACK's rows over a healed series (src/ideas/bars.ts rewrites a symbol's
 * idea_bars when a split TradeStation adjusted later left it in two price
 * frames). Bar events and screen membership recorded on the mixed bars stay
 * wrong after the bars are fixed (XP's −48.3% "big_down" on its 2:1 split
 * day; SOXX's lose_sma200 and death_cross after its 3:1), so for every heal
 * logged in idea_bar_heals not yet applied here:
 *  - the symbol's bar-derived jack_events (BAR_EVENT_TYPES; never screen or
 *    filing events) from the heal's first differing bar are deleted and the
 *    detectors re-run on the healed bars over those sessions, back to the
 *    oldest session jack_events covers;
 *  - its jack_screen_members rows from `frames_from` (the first session
 *    computed on bad bars) are deleted. Membership is a cross-section (ranks,
 *    top-N), so redoing one name means redoing every name on every session:
 *    missing beats wrong. The next session it qualifies, the screen may log a
 *    screen_enter for it (its recent history now reads absent).
 * Driven by the heal log, not just the in-process event, so a heal made by the
 * `npm run scan:ideas` CLI or before a restart is applied on the next pipeline
 * run. The last applied heal id is kept in idea_meta.
 */
import { getDb } from '../db/schema';
import { getBars, getIdeaMeta, setIdeaMeta } from '../db/ideas';
import type { BarHealRow } from '../db/ideas';
import { onBarsRewritten } from '../ideas/bar-events';
import { insertEvents } from './db';
import { BAR_EVENT_TYPES, detectBarEvents } from './events';
import { BARS_KEEP, dropSeries } from './series';

const APPLIED_KEY = 'jack_heals_applied';

export interface JackHealResult { heals: number; eventsDeleted: number; eventsAdded: number; membersDeleted: number }

/** Apply every logged heal not yet applied to JACK's rows. Synchronous; never throws. */
export function applyBarHealsToJack(): JackHealResult {
  const out: JackHealResult = { heals: 0, eventsDeleted: 0, eventsAdded: 0, membersDeleted: 0 };
  try {
    const db = getDb();
    const done = Number(getIdeaMeta(APPLIED_KEY) ?? 0) || 0;
    const heals = db.prepare('SELECT * FROM idea_bar_heals WHERE id > ? ORDER BY id').all(done) as BarHealRow[];
    if (!heals.length) return out;
    const floor = (db.prepare('SELECT MIN(date) AS d FROM jack_events').get() as { d: string | null }).d;
    const types = BAR_EVENT_TYPES.map(() => '?').join(',');
    const delEvents = db.prepare(`DELETE FROM jack_events WHERE symbol = ? AND date >= ? AND type IN (${types})`);
    const delMembers = db.prepare('DELETE FROM jack_screen_members WHERE symbol = ? AND date >= ?');
    for (const h of heals) {
      const from = [h.first_diff, h.frames_from].filter((d): d is string => !!d).sort()[0] ?? null;
      dropSeries(h.symbol);
      // No events stored yet (the pipeline never ran): nothing to redo.
      if (from && floor) {
        out.eventsDeleted += delEvents.run(h.symbol, from, ...BAR_EVENT_TYPES).changes;
        const bars = getBars(h.symbol, BARS_KEEP);
        const since = floor > from ? floor : from;
        const idx: number[] = [];
        for (let i = 1; i < bars.length; i++) if (bars[i].date >= since) idx.push(i);
        if (idx.length) out.eventsAdded += insertEvents(detectBarEvents(h.symbol, bars, idx));
      }
      if (h.frames_from) out.membersDeleted += delMembers.run(h.symbol, h.frames_from).changes;
      out.heals++;
    }
    setIdeaMeta(APPLIED_KEY, String(heals[heals.length - 1].id));
    console.log(`[jack] applied ${out.heals} bar heal(s): ${out.eventsDeleted} bar events deleted, ${out.eventsAdded} re-detected, ${out.membersDeleted} screen rows dropped`);
  } catch (err) {
    console.warn('[jack] applying bar heals failed:', String(err));
  }
  return out;
}

// A heal in this process: apply it now (the pipeline also applies any pending at each run).
onBarsRewritten(() => { applyBarHealsToJack(); });
