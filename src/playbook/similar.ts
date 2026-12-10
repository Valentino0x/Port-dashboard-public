/**
 * Playbook Phase 4 (C6): past entries that look like this one, by fixed
 * matching rules. Deterministic and free (no AI): the assist panel lists them
 * before any paid call. Setup and grade are the effective ones (a linked
 * entry's come from its trade's review), as listEntries gives them.
 */
import { normName } from '../tax/instruments';
import type { SimilarEntry } from './assist-types';
import { listEntries } from './entries';
import { PlaybookError, type PlaybookEntrySummary } from './types';

const MAX_SHARED_TAGS = 3;
const MIN_SCORE = 2;

/** Every other entry scored: same setup +3, same ticker +2, each shared tag +1 (up to 3), same timeframe, direction, regime +1 each; score ≥ 2, highest first, then the newest session. */
export function similarEntries(uid: string, limit = 5): SimilarEntry[] {
  const all = listEntries();
  const me = all.find((e) => e.uid === uid);
  if (!me) throw new PlaybookError(404, 'entry not found');
  const myTags = new Set(me.tags.map((t) => t.id));
  const mySymbol = me.symbol ? normName(me.symbol) : '';
  const scored: { e: PlaybookEntrySummary; score: number; why: string[] }[] = [];
  for (const e of all) {
    if (e.uid === uid) continue;
    let score = 0;
    const why: string[] = [];
    if (me.setup_id != null && e.setup_id === me.setup_id) { score += 3; why.push('same setup'); }
    if (mySymbol && e.symbol && normName(e.symbol) === mySymbol) { score += 2; why.push('same ticker'); }
    for (const t of e.tags.filter((x) => myTags.has(x.id)).slice(0, MAX_SHARED_TAGS)) { score += 1; why.push(`tag "${t.name}"`); }
    if (me.timeframe && e.timeframe === me.timeframe) { score += 1; why.push('same timeframe'); }
    if (me.direction && e.direction === me.direction) { score += 1; why.push('same direction'); }
    if (me.regime && e.regime === me.regime) { score += 1; why.push('same regime'); }
    if (score >= MIN_SCORE) scored.push({ e, score, why });
  }
  scored.sort((a, b) => b.score - a.score
    || (b.e.session_date ?? '').localeCompare(a.e.session_date ?? '')
    || b.e.updated_at.localeCompare(a.e.updated_at)
    || a.e.uid.localeCompare(b.e.uid));
  return scored.slice(0, Math.max(0, limit)).map(({ e, score, why }) => ({
    uid: e.uid, title: e.title, session_date: e.session_date, symbol: e.symbol, setup_name: e.setup_name,
    grade: e.grade, net_pnl: e.net_pnl, r: e.r, score, why,
  }));
}
