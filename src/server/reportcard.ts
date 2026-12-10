import { Router, Request, Response } from 'express';
import { getDb } from '../db/schema';
import { computeAutoStats, computeTrends, ensureMarketBars } from '../db/reportcard-auto';
import { tagUses } from '../playbook/entries';
import { cleanSetupName, createSetup, deactivateSetup } from '../playbook/setups';
import { PlaybookError } from '../playbook/types';

export const reportCardRouter = Router();

const COLS = [
  'discipline_plan', 'discipline_risk', 'discipline_emotion', 'discipline_patience',
  'discipline_process', 'discipline_notes',
  'gross_pnl', 'num_trades', 'wins', 'losses',
  'largest_winner', 'largest_loser', 'avg_r',
  'setup_type', 'setup_grade', 'in_edge',
  'market_regime', 'spy_direction', 'qqq_direction', 'vix_level', 'macro_notes',
  'reflection',
];

interface RcEntry {
  id: number;
  date: string;
  [key: string]: unknown;
}
interface RcTag { id: number; name: string; kind: string; }

function hydrateTags(entry: RcEntry) {
  const db = getDb();
  const tags = db.prepare(`
    SELECT t.id, t.name, t.kind
    FROM rc_entry_tags et
    JOIN rc_tags t ON t.id = et.tag_id
    WHERE et.entry_id = ?
    ORDER BY t.kind, t.name
  `).all(entry.id) as RcTag[];
  return { ...entry, tags };
}

// ── Entries ──

reportCardRouter.get('/api/reportcard/entries', (_req: Request, res: Response) => {
  const db = getDb();
  const rows = db.prepare('SELECT * FROM rc_entries ORDER BY date DESC').all() as RcEntry[];
  res.json(rows.map(hydrateTags));
});

reportCardRouter.get('/api/reportcard/entries/:date', (req: Request, res: Response) => {
  const db = getDb();
  const entry = db.prepare('SELECT * FROM rc_entries WHERE date = ?').get(req.params.date) as RcEntry | undefined;
  if (!entry) return res.status(404).json({ error: 'not found' });
  res.json(hydrateTags(entry));
});

reportCardRouter.post('/api/reportcard/entries', (req: Request, res: Response) => {
  const db = getDb();
  const { date, tagIds = [], ...fields } = req.body ?? {};
  if (!date) return res.status(400).json({ error: 'date required' });

  const tx = db.transaction(() => {
    const existing = db.prepare('SELECT id FROM rc_entries WHERE date = ?').get(date) as { id: number } | undefined;
    const values: Record<string, unknown> = Object.fromEntries(COLS.map((c) => [c, fields[c] ?? null]));
    let entryId: number;

    if (existing) {
      const setClause = COLS.map((c) => `${c} = @${c}`).join(', ');
      db.prepare(
        `UPDATE rc_entries SET ${setClause}, updated_at = datetime('now') WHERE id = @id`,
      ).run({ ...values, id: existing.id });
      entryId = existing.id;
      db.prepare('DELETE FROM rc_entry_tags WHERE entry_id = ?').run(entryId);
    } else {
      const colList = ['date', ...COLS].join(', ');
      const placeholders = ['@date', ...COLS.map((c) => `@${c}`)].join(', ');
      const info = db.prepare(`INSERT INTO rc_entries (${colList}) VALUES (${placeholders})`).run({
        date,
        ...values,
      });
      entryId = Number(info.lastInsertRowid);
    }

    const insertTag = db.prepare('INSERT INTO rc_entry_tags (entry_id, tag_id) VALUES (?, ?)');
    for (const tagId of tagIds) insertTag.run(entryId, tagId);
    return entryId;
  });

  const id = tx();
  const saved = db.prepare('SELECT * FROM rc_entries WHERE id = ?').get(id) as RcEntry;
  res.json(hydrateTags(saved));
});

reportCardRouter.delete('/api/reportcard/entries/:date', (req: Request, res: Response) => {
  const db = getDb();
  const info = db.prepare('DELETE FROM rc_entries WHERE date = ?').run(req.params.date);
  res.json({ deleted: info.changes });
});

// ── Tags ──

reportCardRouter.get('/api/reportcard/tags', (req: Request, res: Response) => {
  const db = getDb();
  const kind = typeof req.query.kind === 'string' ? req.query.kind : undefined;
  const where = kind ? 'WHERE t.kind = ?' : '';
  const params = kind ? [kind] : [];
  const rows = db.prepare(`
    SELECT t.id, t.name, t.kind,
           (SELECT COUNT(*) FROM rc_entry_tags WHERE tag_id = t.id)
             + (SELECT COUNT(*) FROM playbook_entry_tags WHERE tag_id = t.id)
             + (SELECT COUNT(*) FROM playbook_trade_tags WHERE tag_id = t.id) AS usage_count
    FROM rc_tags t
    ${where}
    ORDER BY usage_count DESC, t.name
  `).all(...params);
  res.json(rows);
});

reportCardRouter.post('/api/reportcard/tags', (req: Request, res: Response) => {
  const db = getDb();
  const name = String(req.body?.name ?? '').trim();
  const kind = req.body?.kind;
  if (!name || !['good', 'bad'].includes(kind)) {
    return res.status(400).json({ error: 'name and kind (good|bad) required' });
  }
  try {
    const info = db.prepare('INSERT INTO rc_tags (name, kind) VALUES (?, ?)').run(name, kind);
    return res.json({ id: Number(info.lastInsertRowid), name, kind, usage_count: 0 });
  } catch (err) {
    if ((err as { code?: string }).code === 'SQLITE_CONSTRAINT_UNIQUE') {
      const existing = db.prepare('SELECT * FROM rc_tags WHERE name = ? AND kind = ?').get(name, kind);
      return res.json(existing);
    }
    throw err;
  }
});

reportCardRouter.delete('/api/reportcard/tags/:id', (req: Request, res: Response) => {
  const db = getDb();
  // Day tags cascade away with the tag; a Playbook entry's or trade's tags never silently do.
  const inPlaybook = tagUses(Number(req.params.id));
  if (inPlaybook > 0) {
    return res.status(409).json({ error: `tag is used by ${inPlaybook} Playbook entries or trades` });
  }
  try {
    const info = db.prepare('DELETE FROM rc_tags WHERE id = ?').run(req.params.id);
    return res.json({ deleted: info.changes });
  } catch (err) {
    if ((err as { code?: string }).code === 'SQLITE_CONSTRAINT_FOREIGNKEY') return res.status(409).json({ error: 'tag is still in use' });
    throw err;
  }
});

// ── Setups ──

reportCardRouter.get('/api/reportcard/setups', (_req: Request, res: Response) => {
  const db = getDb();
  const rows = db.prepare('SELECT * FROM rc_setups WHERE active = 1 ORDER BY name').all();
  res.json(rows);
});

// Writes go through src/playbook/setups.ts, rc_setups' one writer (the
// Playbook's setups are these rows). An existing name comes back as its row,
// revived if it was inactive.
reportCardRouter.post('/api/reportcard/setups', (req: Request, res: Response) => {
  try {
    const name = cleanSetupName(String(req.body?.name ?? ''));
    const { row, created } = createSetup({ name }, { ifActive: 'return' });
    return res.json(created ? { id: row.id, name: row.name, active: 1 } : row);
  } catch (err) {
    if (err instanceof PlaybookError) return res.status(err.status).json({ error: err.message });
    throw err;
  }
});

reportCardRouter.delete('/api/reportcard/setups/:id', (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (Number.isSafeInteger(id)) deactivateSetup(id);
  res.json({ ok: true });
});

// ── Auto-fill + trends (computed from closed_trades / snapshots / bars) ──

reportCardRouter.get('/api/reportcard/auto/:date', async (req: Request, res: Response) => {
  const date = String(req.params.date);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'bad date' });
  await ensureMarketBars();
  res.json(computeAutoStats(date));
});

reportCardRouter.get('/api/reportcard/trends', (_req: Request, res: Response) => {
  try {
    res.json(computeTrends());
  } catch (err) {
    res.status(500).json({ error: 'Failed to compute trends', detail: String(err) });
  }
});
