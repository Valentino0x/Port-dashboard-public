/**
 * Read-only views of the checklist tables for the Playbook (Phase 3, C2 / C9):
 * the Stocks in Play row behind a trade's planned stop, the regime recorded
 * per session, and a session's digest for an entry's pre-fills. Raw SQL over
 * getDb() only, so src/playbook/* can import it without an import cycle.
 * FROZEN by the Phase 3 contract (written verbatim at step 0).
 */
import { getDb } from '../db/schema';
import { futuresFamily } from '../discipline/rules';
import { normName } from '../tax/instruments';
import {
  isAutoError, REGIME_ITEM_KEY, REGIMES,
  type AutoReading, type Bias, type CatalystKind, type ChecklistDigest, type ChecklistSection, type Regime,
  type SipDigestRow, type SipDirection, type SipLevels, type SipRef,
} from './types';

/** The key a ticker matches on: '/' + a future's family ('/MNQZ26', '/NQ' → '/NQ'), else normName ('BRK.B' → 'BRKB'). */
export function sipKeyOf(ticker: string): string {
  const t = ticker.trim().toUpperCase();
  return t.startsWith('/') ? `/${futuresFamily(t)}` : normName(t);
}

function parseJson<T>(s: string | null): T | null {
  if (!s) return null;
  try { return JSON.parse(s) as T; } catch { return null; }
}

/** A JSON list of finite numbers (targets_json); anything else reads as []. */
export function targetsOf(json: string | null): number[] {
  const a = parseJson<unknown>(json);
  return Array.isArray(a) ? a.filter((x): x is number => typeof x === 'number' && Number.isFinite(x)) : [];
}

const LEVEL_KEYS = ['pdh', 'pdl', 'pdc', 'pmh', 'pml'] as const;

/** The five levels of a levels_json / levels_auto_json object; null when there is none. */
export function levelsOf(json: string | null): SipLevels | null {
  const o = parseJson<Record<string, unknown>>(json);
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
  const out = {} as SipLevels;
  for (const k of LEVEL_KEYS) {
    const v = o[k];
    out[k] = typeof v === 'number' && Number.isFinite(v) ? v : null;
  }
  return out;
}

interface SipIndexRow {
  uid: string; session_date: string; ticker: string; direction: SipDirection | null; stop: number | null; stop_set_at: string | null;
  targets_json: string | null; setup_id: number | null; a_list: number; catalyst: string | null;
}

/** `${session_date}|${sipKeyOf(ticker)}` → the daily sessions' ACTIVE Stocks in Play rows (the first by sort order when two share a key). */
export function sipIndex(): Map<string, SipRef> {
  const rows = getDb().prepare(`
    SELECT uid, session_date, ticker, direction, stop, stop_set_at, targets_json, setup_id, a_list, catalyst
    FROM stocks_in_play WHERE session_kind = 'daily' AND status = 'active'
    ORDER BY session_date, sort_order, id`).all() as SipIndexRow[];
  const out = new Map<string, SipRef>();
  for (const r of rows) {
    const key = `${r.session_date}|${sipKeyOf(r.ticker)}`;
    if (out.has(key)) continue;
    out.set(key, {
      session_date: r.session_date, uid: r.uid, ticker: r.ticker, direction: r.direction, stop: r.stop, stop_set_at: r.stop_set_at,
      targets: targetsOf(r.targets_json), setup_id: r.setup_id, a_list: r.a_list === 1, catalyst: r.catalyst,
    });
  }
  return out;
}

/** ET session date → the regime on that day's daily checklist (item 'regime'). */
export function regimeByDate(): Map<string, Regime> {
  const rows = getDb().prepare(`
    SELECT session_date, user_value FROM checklist_responses
    WHERE session_kind = 'daily' AND item_key = ? AND user_value IS NOT NULL`).all(REGIME_ITEM_KEY) as { session_date: string; user_value: string }[];
  const out = new Map<string, Regime>();
  for (const r of rows) if ((REGIMES as readonly string[]).includes(r.user_value)) out.set(r.session_date, r.user_value as Regime);
  return out;
}

interface DigestSipRow {
  uid: string; ticker: string; direction: SipDirection | null; catalyst: string | null; catalyst_kind: CatalystKind | null;
  gap_pct: number | null; rvol: number | null; levels_json: string | null; levels_auto_json: string | null;
  entry_plan: string | null; stop: number | null; targets_json: string | null; size: string | null; invalidation: string | null;
  a_list: number; resembles: string | null;
}

/** The daily session of `sessionDate` as the Playbook's pre-fills read it; null when there is none. */
export function checklistDigest(sessionDate: string): ChecklistDigest | null {
  const db = getDb();
  const s = db.prepare(`
    SELECT id, session_date, user_bias, user_conviction, game_plan, locked_at
    FROM checklist_sessions WHERE kind = 'daily' AND session_date = ?`).get(sessionDate) as
    { id: number; session_date: string; user_bias: Bias | null; user_conviction: number | null; game_plan: string | null; locked_at: string | null } | undefined;
  if (!s) return null;
  const items = (db.prepare(`
    SELECT i.section, r.item_key, i.label, r.auto_value_json, r.user_value
    FROM checklist_responses r JOIN checklist_items i ON i.id = r.item_id
    WHERE r.session_id = ? ORDER BY i.section, i.sort_order, i.id`).all(s.id) as
    { section: ChecklistSection; item_key: string; label: string; auto_value_json: string | null; user_value: string | null }[])
    .map((r) => {
      const auto = parseJson<AutoReading>(r.auto_value_json);
      const value = auto && !isAutoError(auto) ? auto : null;
      const lines = value && Array.isArray(value.lines) ? value.lines.map((l) => `${l.label}: ${l.value}`) : [];
      return {
        section: r.section, item_key: r.item_key, label: r.label, lines, user_value: r.user_value,
        as_of: value && typeof value.asOf === 'string' ? value.asOf : null, stale: value?.stale === true,
      };
    });
  const regimeRaw = items.find((i) => i.item_key === REGIME_ITEM_KEY)?.user_value ?? null;
  const sip = (db.prepare(`
    SELECT p.uid, p.ticker, p.direction, p.catalyst, p.catalyst_kind, p.gap_pct, p.rvol, p.levels_json, p.levels_auto_json,
           p.entry_plan, p.stop, p.targets_json, p.size, p.invalidation, p.a_list,
           COALESCE(st.name, e.title, p.resembles_text) AS resembles
    FROM stocks_in_play p
    LEFT JOIN rc_setups st ON st.id = p.setup_id
    LEFT JOIN playbook_entries e ON e.uid = p.playbook_entry_uid
    WHERE p.session_id = ? AND p.status = 'active' ORDER BY p.sort_order, p.id`).all(s.id) as DigestSipRow[])
    .map((r): SipDigestRow => ({
      uid: r.uid, ticker: r.ticker, direction: r.direction, catalyst: r.catalyst, catalyst_kind: r.catalyst_kind,
      gap_pct: r.gap_pct, rvol: r.rvol, levels: levelsOf(r.levels_json) ?? levelsOf(r.levels_auto_json),
      entry_plan: r.entry_plan, stop: r.stop, targets: targetsOf(r.targets_json), size: r.size, invalidation: r.invalidation,
      a_list: r.a_list === 1, resembles: r.resembles,
    }));
  return {
    session_id: s.id, session_date: s.session_date, user_bias: s.user_bias, user_conviction: s.user_conviction,
    game_plan: s.game_plan, locked_at: s.locked_at,
    regime: regimeRaw && (REGIMES as readonly string[]).includes(regimeRaw) ? (regimeRaw as Regime) : null,
    items, sip,
  };
}
