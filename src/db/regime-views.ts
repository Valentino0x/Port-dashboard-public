/**
 * Query layer for regime_views — the trader's agree/disagree on the Factor
 * Monitor's regime call for a session.
 */
import { getDb } from './schema';

export type MyView = 'agree' | 'disagree';

export interface RegimeView {
  date: string;
  regime: string;
  probability: number;
  myView: MyView;
  updatedAt: string;
}

interface Row {
  date: string;
  regime: string;
  probability: number;
  my_view: MyView;
  updated_at: string;
}

const toView = (r: Row): RegimeView => ({
  date: r.date, regime: r.regime, probability: r.probability, myView: r.my_view, updatedAt: r.updated_at,
});

export function upsertRegimeView(date: string, regime: string, probability: number, myView: MyView): RegimeView {
  const updatedAt = new Date().toISOString();
  getDb().prepare(`
    INSERT INTO regime_views (date, regime, probability, my_view, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(date, regime) DO UPDATE SET
      probability = excluded.probability, my_view = excluded.my_view, updated_at = excluded.updated_at
  `).run(date, regime, probability, myView, updatedAt);
  return { date, regime, probability, myView, updatedAt };
}

export function regimeViewsOn(date: string): RegimeView[] {
  return (getDb().prepare('SELECT * FROM regime_views WHERE date = ? ORDER BY regime').all(date) as Row[]).map(toView);
}
