/**
 * Playbook Phase 4 (A1): the round-trip roll-up. Each round trip
 * (src/db/round-trips.ts, keyed account|symbol|openDate) gets the setup and
 * grade its Playbook trades' reviews give it, so the round-trip readers (the
 * History table, setup stats by trip, JACK's review and position panels,
 * trip-context's suggestion) read the one writer of grade and setup (C5).
 * A trip whose reviewed trades disagree reads mixed, with no setup or grade.
 *
 * Part of an import cycle (round-trips → rollup → trades-data → trades →
 * round-trips): nothing here runs at load time. Reads only.
 */
import { getDb } from '../db/schema';
import { tripIndex } from './trades-data';
import type { Grade } from './types';

export interface TripPlaybook { setup: string | null; grade: Grade | null; mixed: boolean; keys: string[] }

let memo: { index: Map<string, string[]>; sig: string; labels: Map<string, TripPlaybook> } | null = null;

function reviewSig(): string {
  const db = getDb();
  const r = db.prepare('SELECT COUNT(*) AS n, MAX(updated_at) AS t, TOTAL(setup_id) AS s, TOTAL(unicode(grade)) AS g FROM playbook_reviews').get() as
    { n: number; t: string | null; s: number; g: number };
  const s = db.prepare('SELECT COUNT(*) AS n, MAX(updated_at) AS t FROM rc_setups').get() as { n: number; t: string | null };
  return `${r.n}|${r.t ?? ''}|${r.s}|${r.g}#${s.n}|${s.t ?? ''}`;
}

/**
 * Trip key → its Playbook labels (A1), memoized on the trip index (which
 * follows the trade book: rebuilt when what it is built from changes,
 * tradeBookVersion's rule) and the reviews' and setups' COUNT|MAX(updated_at).
 */
export function playbookTripLabels(): Map<string, TripPlaybook> {
  const index = tripIndex();
  const sig = reviewSig();
  if (memo && memo.index === index && memo.sig === sig) return memo.labels;
  const reviews = new Map(
    (getDb().prepare('SELECT r.trade_key, r.grade, s.name FROM playbook_reviews r LEFT JOIN rc_setups s ON s.id = r.setup_id').all() as
      { trade_key: string; grade: Grade | null; name: string | null }[]).map((r) => [r.trade_key, r]),
  );
  const labels = new Map<string, TripPlaybook>();
  for (const [trip, keys] of index) {
    const setups = new Set<string>();
    const grades = new Set<Grade>();
    for (const k of keys) {
      const r = reviews.get(k);
      if (r?.name) setups.add(r.name);
      if (r?.grade) grades.add(r.grade);
    }
    labels.set(trip, {
      setup: setups.size === 1 ? [...setups][0] : null,
      grade: grades.size === 1 ? [...grades][0] : null,
      mixed: setups.size > 1 || grades.size > 1,
      keys,
    });
  }
  memo = { index, sig, labels };
  return labels;
}
