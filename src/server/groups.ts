/**
 * Link groups — the multi-window "follow the same symbol" mechanism.
 *
 * A group is a tiny piece of shared state ({ symbol, source, updatedAt })
 * keyed by a letter. Every dashboard window picks a group; when any window in
 * that group selects a symbol (position row, idea hit, scan result…) the
 * change is written here and broadcast over the WebSocket as
 * `{ type: 'group', group, symbol, source, updatedAt }`, so every other
 * window in the same group re-renders on it. Windows in other groups ignore
 * it. A window that has "hold" on keeps its current symbol until released.
 *
 * State lives in the `settings` table (key `linkGroups`) so a freshly opened
 * window — or a phone hitting the same backend — starts on each group's last
 * symbol, and it survives a server restart.
 */
import { Router, Request, Response } from 'express';
import { getDb } from '../db/schema';
import { broadcastMessage } from './ws';

export const GROUP_IDS = ['A', 'B', 'C', 'D'] as const;
export type GroupId = (typeof GROUP_IDS)[number];

export interface GroupState {
  symbol: string | null;
  /** Where the last selection came from, e.g. "positions", "ideas", "chart". */
  source: string | null;
  updatedAt: string | null;
}

export type GroupsSnapshot = Record<GroupId, GroupState>;

const SETTINGS_KEY = 'linkGroups';
const EMPTY: GroupState = { symbol: null, source: null, updatedAt: null };

let cache: GroupsSnapshot | null = null;

function load(): GroupsSnapshot {
  if (cache) return cache;
  const out = Object.fromEntries(GROUP_IDS.map((g) => [g, { ...EMPTY }])) as GroupsSnapshot;
  try {
    const row = getDb()
      .prepare('SELECT value FROM settings WHERE key = ?')
      .get(SETTINGS_KEY) as { value: string } | undefined;
    if (row) {
      const parsed = JSON.parse(row.value) as Partial<Record<string, Partial<GroupState>>>;
      for (const g of GROUP_IDS) {
        const s = parsed[g];
        if (s && typeof s === 'object') {
          out[g] = {
            symbol: typeof s.symbol === 'string' ? s.symbol : null,
            source: typeof s.source === 'string' ? s.source : null,
            updatedAt: typeof s.updatedAt === 'string' ? s.updatedAt : null,
          };
        }
      }
    }
  } catch {
    // corrupt or missing row — start empty
  }
  cache = out;
  return out;
}

function persist(): void {
  if (!cache) return;
  getDb()
    .prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    )
    .run(SETTINGS_KEY, JSON.stringify(cache));
}

export function isGroupId(id: unknown): id is GroupId {
  return typeof id === 'string' && (GROUP_IDS as readonly string[]).includes(id);
}

export function getGroups(): GroupsSnapshot {
  return load();
}

/** Normalize a user-supplied symbol; returns null if it's unusable. */
export function normalizeSymbol(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim().toUpperCase();
  if (!s || s.length > 32) return null;
  // Letters, digits and the punctuation brokers use (BRK.B, /ES, ESZ26, SPY 240920C500).
  if (!/^[A-Z0-9./:\- $]+$/.test(s)) return null;
  return s;
}

/**
 * Set a group's symbol and tell every connected window. Returns the new state,
 * or null when the symbol was rejected. A no-op (same symbol) still rebroadcasts
 * so a held window that releases hold can re-sync by re-selecting.
 */
export function setGroupSymbol(group: GroupId, rawSymbol: unknown, source?: unknown): GroupState | null {
  const symbol = normalizeSymbol(rawSymbol);
  if (!symbol) return null;
  const groups = load();
  const state: GroupState = {
    symbol,
    source: typeof source === 'string' && source.trim() ? source.trim().slice(0, 40) : null,
    updatedAt: new Date().toISOString(),
  };
  groups[group] = state;
  persist();
  broadcastMessage({ type: 'group', group, ...state });
  return state;
}

/** Handle a `group:set` frame sent by a browser over the WebSocket. */
export function handleGroupFrame(frame: Record<string, unknown>): void {
  if (frame.type !== 'group:set') return;
  if (!isGroupId(frame.group)) return;
  setGroupSymbol(frame.group, frame.symbol, frame.source);
}

export const groupsRouter = Router();

groupsRouter.get('/api/groups', (_req: Request, res: Response) => {
  res.json(getGroups());
});

groupsRouter.post('/api/groups/:id', (req: Request, res: Response) => {
  const id = String(req.params.id ?? '').toUpperCase();
  if (!isGroupId(id)) {
    res.status(400).json({ error: `Unknown group ${id}; use one of ${GROUP_IDS.join(', ')}` });
    return;
  }
  const body = (req.body ?? {}) as Record<string, unknown>;
  const state = setGroupSymbol(id, body.symbol, body.source);
  if (!state) {
    res.status(400).json({ error: 'symbol is required' });
    return;
  }
  res.json({ group: id, ...state });
});
