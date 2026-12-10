/**
 * publish mode (a stub for Phase 2): the recorded cells, into study.db's
 * rt_records, one row per pool × timeframe × side × rule set × sample with
 * its verdict and its statistics as JSON. Phase 2's live engine and Shadow
 * Book v2 will read these (and show a no-edge cell with its record, never
 * ranked). Only the cells VERDICTS.md records are written, with the
 * record's verdicts:
 *  - the confirm run VERDICTS.md names: each recorded cell's discovery and
 *    confirm verdicts with their statistics, and its combined verdict
 *    (sample 'pooled');
 *  - a holdout run that judged that record: each recorded cell's holdout row,
 *    the pre-registered holdout rule's judgement (stats.ts holdoutJudgement)
 *    for a recorded hold-up, 'not judged' for any other cell.
 * Dev and synthetic runs are never published; the CLI's reportGate refuses
 * any other run first.
 */
import type Database from 'better-sqlite3';
import type { Timeframe } from '../../strategies/ten-ema';
import type { StudyResults } from './results';
import { holdoutJudgement } from './stats';

export function publishRecords(db: Database.Database, r: StudyResults): number {
  if (!r.evidence) throw new Error(`a ${r.run.mode} run is never published: only confirm and holdout runs are evidence`);
  const rec = r.recorded;
  if (!rec) throw new Error('there is no VERDICTS.md record: nothing is published before the confirm verdicts exist');
  if (r.run.mode === 'confirm' && rec.runId !== r.run.id) throw new Error(`VERDICTS.md records confirm run ${rec.runId}, not run ${r.run.id}`);
  if (r.run.mode === 'holdout' && Number(r.run.params.verdictsRunId) !== rec.runId) throw new Error(`holdout run ${r.run.id} judged confirm run ${String(r.run.params.verdictsRunId)}, not the recorded run ${rec.runId}`);
  const up = db.prepare(`INSERT INTO rt_records (pool, tf, side, set_name, sample, run_id, spec_hash, verdict, record, published_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(pool, tf, side, set_name, sample) DO UPDATE SET run_id = excluded.run_id, spec_hash = excluded.spec_hash,
      verdict = excluded.verdict, record = excluded.record, published_at = excluded.published_at`);
  const at = new Date().toISOString();
  let n = 0;
  db.transaction(() => {
    for (const c of rec.cells) {
      const g = r.stats.groups.find((x) => x.pool === c.pool && x.tf === c.tf && x.side === c.side);
      const cell = g?.family[c.set];
      if (r.run.mode === 'confirm') {
        up.run(c.pool, c.tf, c.side, c.set, 'discovery', r.run.id, r.run.specHash, c.discovery, JSON.stringify(cell?.discovery ?? null), at);
        up.run(c.pool, c.tf, c.side, c.set, 'confirm', r.run.id, r.run.specHash, c.confirm, JSON.stringify(cell?.confirm ?? null), at);
        up.run(c.pool, c.tf, c.side, c.set, 'pooled', r.run.id, r.run.specHash, c.verdict, JSON.stringify(cell?.pooled ?? null), at);
        n += 3;
      } else {
        const judged = c.verdict === 'holds up' ? (cell ? holdoutJudgement(cell.holdout, c.tf as Timeframe) : 'too few to judge in the holdout') : 'not judged';
        up.run(c.pool, c.tf, c.side, c.set, 'holdout', r.run.id, r.run.specHash, judged, JSON.stringify(cell?.holdout ?? null), at);
        n++;
      }
    }
  })();
  return n;
}
